package bot

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func checkNode(t *testing.T, args map[string]any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Getenv("NODE_BIN"), "test/blaze/reference/edges.mjs")
	cmd.Dir = os.Getenv("NODE_SDK")
	cmd.Stdin = bytes.NewReader(mustJSON(t, args))
	out, err := cmd.CombinedOutput()
	require.NoError(t, err, string(out))
	if len(out) > 0 {
		t.Log(string(out))
	}
}

func packedJSON(t *testing.T, raw string) []byte {
	t.Helper()
	var b bytes.Buffer
	gz := gzip.NewWriter(&b)
	_, err := gz.Write([]byte(raw))
	require.NoError(t, err)
	err = gz.Close()
	require.NoError(t, err)
	return b.Bytes()
}

func TestBlazeNodeParityJSON(t *testing.T) {
	// Exercise the SDK decoder and transaction routing before passing the original
	// JSON to Node. Re-encoding it here would discard number spellings and keys.
	var cases []map[string]any
	client := NewBlazeClient("", "", "")
	deep := strings.Repeat("[", 3000) + "0" + strings.Repeat("]", 3000)
	for _, raw := range []string{
		`{"action":"CREATE_MESSAGE","data":{"message_id":"m","source":"ACKNOWLEDGE_MESSAGE_RECEIPT","Source":null}}`,
		`{"action":"CREATE_MESSAGE","data":{"message_id":"m","MESSAGE_ID":null,"user_id":"first","USER_ID":"last"}}`,
		`{"action":"CREATE_MESSAGE","data":{"message_id":"m","source":1,"Source":"later"}}`,
		`{"id":"tx","error":{"code":429,"status":202},"Error":{"description":"backoff"}}`,
		`{"id":"tx","error":{"Code":429,"code":null,"extra":{"Code":429.0}}}`,
		`{"id":"tx","error":{"code":429},"Error":null}`,
		`{"id":"tx","error":{"code":403,"status":202},"Error":{"code":404,"extra":{"KeepCase":true}}}`,
		`{"id":"tx","error":{"code":429.0}}`, `{"id":"tx","error":{"CODE":4.29e2}}`,
		`{"id":"tx","error":{"status":5e2}}`, `{"id":"tx","error":{"status":500.0}}`,
		`{"id":"tx","error":{"code":429,"status":202,"extra":{"status":5e2}}}`,
		`{"id":"tx","data":{"error":{"code":429.0}}}`,
		`{"id":"tx","action":"CREATE_MESSAGE","data":` + deep + `}`,
		`{"action":"OTHER","data":` + deep + `}`,
		`{"action":"CREATE_MESSAGE","data":{"message_id":"m","unknown":` + deep + `}}`,
		`{"id":"tx","data":` + deep + `,"error":{"code":403,"status":202}}`,
		`{"id":"tx","error":{"code":429.0},"data":` + deep + `}`,
		`{"id":"tx","error":{"code":403,"extra":{"code":429.0}},"data":` + deep + `}`,
		`{"id":"tx","data":"` + strings.Repeat("a", 8<<20) + `","error":{"code":403,"extra":{"status":5e2}}}`,
		`{"id":"tx","error":{"description":"amount:4.29e2","code":403,"extra":{"key:3.0":"status:5e2"}}}`,
		`{"id":"tx","\u0065rror":{"\u0063ode":4.29e2}}`,
	} {
		observed := map[string]any{}
		client.mc.transactions.set("tx", func(m BlazeMessage) error {
			observed["reply"] = m.Error
			return nil
		})
		err := parseMessage(t.Context(), client.mc, bytes.NewReader(packedJSON(t, raw)))
		if err != nil {
			observed["invalid"] = true
		}
		select {
		case m := <-client.mc.readBuffer:
			observed["message"] = []string{m.MessageId, m.UserId, m.Source}
		default:
		}
		cases = append(cases, map[string]any{"raw": raw, "observed": observed})
	}
	checkNode(t, map[string]any{"scenario": "json", "cases": cases})
}

func startPeer(t *testing.T, scenario string, handler http.HandlerFunc) (*BlazeClient, map[string]any) {
	t.Helper()
	server := httptest.NewTLSServer(handler)
	t.Cleanup(server.Close)
	client := blazeClientForTestServer(t, server)
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	return client, map[string]any{
		"url":      "wss://" + blazeUri,
		"ca":       string(ca),
		"scenario": scenario,
		"keys":     map[string]string{"app_id": client.uid, "session_id": client.sid, "session_private_key": client.key},
	}
}

func testPeer(t *testing.T, ctx context.Context, scenario string, options *websocket.AcceptOptions, subscribed func(*websocket.Conn) error) (*BlazeClient, map[string]any) {
	t.Helper()
	return startPeer(t, scenario, func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, options)
		if err != nil {
			t.Error(err)
			return
		}
		defer c.CloseNow()
		for {
			_, rd, err := c.Reader(ctx)
			if err != nil {
				return
			}
			var req BlazeMessage
			err = decodeBlazeMessage(rd, &req)
			if err != nil {
				t.Error(err)
				return
			}
			err = writeBlazeTestMessage(t, c, BlazeMessage{Id: req.Id})
			if err != nil {
				t.Error(err)
				return
			}
			if req.Action == "LIST_PENDING_MESSAGES" && subscribed != nil {
				err = subscribed(c)
				if err != nil {
					t.Error(err)
					return
				}
			}
		}
	})
}

func TestBlazeNodeParityBacklog(t *testing.T) {
	t.Run("full", func(t *testing.T) { compareBacklog(t, 102400, 0) })
	t.Run("slow_callbacks", func(t *testing.T) { compareBacklog(t, 128, 26*time.Millisecond) })
	t.Run("two_long_callbacks", func(t *testing.T) { compareBacklog(t, 2, 1600*time.Millisecond) })
}

// Hold the first callback until the barrier reply confirms that all preceding
// deliveries are queued. The next send must succeed while callbacks run.
func compareBacklog(t *testing.T, size int, work time.Duration) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	hold := packedJSON(t, `{"action":"CREATE_MESSAGE","data":{"message_id":"hold"}}`)
	data := packedJSON(t, `{"action":"CREATE_MESSAGE","data":{"message_id":"m","category":"PLAIN_TEXT"}}`)
	client, args := testPeer(t, ctx, "backlog", nil, func(c *websocket.Conn) error {
		err := c.Write(ctx, websocket.MessageBinary, hold)
		if err != nil {
			return err
		}
		for range size {
			err = c.Write(ctx, websocket.MessageBinary, data)
			if err != nil {
				return err
			}
		}
		return nil
	})
	result := make(chan error, 1)
	count := 0
	finished := errors.New("drained")
	err := client.Loop(ctx, blazeTestListener(func(m MessageView) error {
		if m.MessageId == "hold" {
			err := client.SendPlainText(ctx, m, "barrier")
			if err != nil {
				return err
			}
			require.Len(t, client.mc.readBuffer, size)
			go func() { result <- client.SendPlainText(ctx, m, "during drain") }()
			return nil
		}
		if work > 0 {
			until := time.Now().Add(work)
			for time.Now().Before(until) {
			}
		}
		count++
		if count == size {
			if work > 0 {
				require.Len(t, result, 1, "send must complete before the last slow callback returns")
			}
			err := <-result
			if err != nil {
				return err
			}
			return finished
		}
		return nil
	}))
	require.ErrorIs(t, err, finished)
	args["count"] = count
	args["workMs"] = work.Milliseconds()
	checkNode(t, args)
}

// Capture the upgraded socket to control which frames share a TLS write.
type upgradedPeer struct {
	http.ResponseWriter
	conn net.Conn
}

func (p *upgradedPeer) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(p.ResponseWriter).Hijack()
	p.conn = conn
	return conn, rw, err
}

func readPeerRequest(t *testing.T, ctx context.Context, c *websocket.Conn, action string) (string, bool) {
	t.Helper()
	_, rd, err := c.Reader(ctx)
	if !assert.NoError(t, err) {
		return "", false
	}
	var req BlazeMessage
	err = decodeBlazeMessage(rd, &req)
	return req.Id, assert.NoError(t, err) && assert.Equal(t, action, req.Action)
}

func binaryFrame(t *testing.T, raw string) []byte {
	t.Helper()
	payload := packedJSON(t, raw)
	assert.Less(t, len(payload), 126)
	return append([]byte{0x82, byte(len(payload))}, payload...)
}

func TestBlazeNodeParityReplyDuringDispatch(t *testing.T) {
	// Unlike the backlog test, start the send before either delivery arrives.
	// Each group of frames is written to the TLS connection in a single call.
	for _, tc := range []struct {
		name   string
		groups []int
		gap    time.Duration
	}{
		{"joined", []int{3}, 0},
		{"split", []int{1, 1, 1}, 0},
		{"split_after_a", []int{1, 2}, 0},
		{"split_after_b", []int{2, 1}, 0},
		{"spread", []int{1, 1, 1}, 15 * time.Millisecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const work = 1600 * time.Millisecond
			ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
			defer cancel()
			a := binaryFrame(t, `{"action":"CREATE_MESSAGE","data":{"message_id":"a"}}`)
			b := binaryFrame(t, `{"action":"CREATE_MESSAGE","data":{"message_id":"b"}}`)
			client, args := startPeer(t, "replyDuringDispatch", func(w http.ResponseWriter, r *http.Request) {
				peer := &upgradedPeer{ResponseWriter: w}
				c, err := websocket.Accept(peer, r, nil)
				if !assert.NoError(t, err) {
					return
				}
				defer c.CloseNow()
				listID, ok := readPeerRequest(t, ctx, c, "LIST_PENDING_MESSAGES")
				if !ok {
					return
				}
				err = writeBlazeTestMessage(t, c, BlazeMessage{Id: listID})
				if !assert.NoError(t, err) {
					return
				}
				id, ok := readPeerRequest(t, ctx, c, createMessageAction)
				if !ok {
					return
				}
				reply := binaryFrame(t, fmt.Sprintf(`{"id":%q}`, id))
				frames := [][]byte{a, b, reply}
				for i, n := range tc.groups {
					if i > 0 {
						time.Sleep(tc.gap)
					}
					_, err = peer.conn.Write(bytes.Join(frames[:n], nil))
					if !assert.NoError(t, err) {
						return
					}
					frames = frames[n:]
				}
				_, _, _ = c.Reader(ctx)
			})
			result := make(chan error, 1)
			go func() { result <- client.SendPlainText(ctx, MessageView{}, "check") }()
			var order []string
			finished := errors.New("delivered")
			err := client.Loop(ctx, blazeTestListener(func(m MessageView) error {
				until := time.Now().Add(work)
				for time.Now().Before(until) {
				}
				order = append(order, m.MessageId)
				if len(order) < 2 {
					return nil
				}
				require.Len(t, result, 1, "send must complete before the last slow callback returns")
				require.NoError(t, <-result)
				return finished
			}))
			require.ErrorIs(t, err, finished)
			require.Equal(t, []string{"a", "b"}, order)
			args["order"], args["workMs"] = order, work.Milliseconds()
			for _, build := range []string{"index.js", "index.mjs"} {
				t.Run(build, func(t *testing.T) {
					args["build"] = build
					checkNode(t, args)
				})
			}
		})
	}
}

func TestBlazeNodeParityCloseOrder(t *testing.T) {
	t.Run("space", func(t *testing.T) { compareCloseOrder(t, 3) })
	t.Run("full", func(t *testing.T) { compareCloseOrder(t, 102400) })
}

func compareCloseOrder(t *testing.T, size int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	hold := packedJSON(t, `{"action":"CREATE_MESSAGE","data":{"message_id":"hold"}}`)
	data := packedJSON(t, `{"action":"CREATE_MESSAGE","data":{"message_id":"m"}}`)
	end := packedJSON(t, `{"action":"CREATE_MESSAGE","data":{"message_id":"end"}}`)
	var tail []byte
	for _, id := range []string{"a", "b", "c"} {
		frame := binaryFrame(t, fmt.Sprintf(`{"action":"CREATE_MESSAGE","data":{"message_id":%q}}`, id))
		tail = append(tail, frame...)
	}
	tail = append(tail, 0x88, 2, 0x03, 0xe9) // Close 1001
	var connections atomic.Int32
	client, args := startPeer(t, "closeOrder", func(w http.ResponseWriter, r *http.Request) {
		peer := &upgradedPeer{ResponseWriter: w}
		c, err := websocket.Accept(peer, r, nil)
		if !assert.NoError(t, err) {
			return
		}
		defer c.CloseNow()
		listID, ok := readPeerRequest(t, ctx, c, "LIST_PENDING_MESSAGES")
		if !ok {
			return
		}
		first := connections.Add(1)%2 == 1
		if first {
			// Dispatch cannot consume a slot before the subscription reply.
			err = c.Write(ctx, websocket.MessageBinary, hold)
			for i := 1; i < size && err == nil; i++ {
				err = c.Write(ctx, websocket.MessageBinary, data)
			}
			if !assert.NoError(t, err) {
				return
			}
		}
		err = writeBlazeTestMessage(t, c, BlazeMessage{Id: listID})
		if !assert.NoError(t, err) {
			return
		}
		if first {
			_, err = peer.conn.Write(tail)
		} else {
			err = c.Write(ctx, websocket.MessageBinary, end)
		}
		assert.NoError(t, err)
		_, _, _ = c.Reader(ctx)
	})
	finished := errors.New("end")
	var count int
	var order []string
	listener := blazeTestListener(func(m MessageView) error {
		switch m.MessageId {
		case "hold":
			time.Sleep(150 * time.Millisecond)
		case "m":
			count++
		case "end":
			return finished
		default:
			require.Equal(t, size-1, count)
			order = append(order, m.MessageId)
		}
		return nil
	})
	err := client.Loop(ctx, listener)
	require.Equal(t, websocket.StatusGoingAway, websocket.CloseStatus(err))
	err = client.Loop(ctx, listener)
	require.ErrorIs(t, err, finished)
	require.Equal(t, size-1, count)
	require.Equal(t, []string{"a", "b", "c"}, order)
	args["count"], args["order"] = count, order
	checkNode(t, args)
}

func TestBlazeNodeParityFragments(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	var b bytes.Buffer
	gz, err := gzip.NewWriterLevel(&b, gzip.NoCompression)
	require.NoError(t, err)
	_, err = fmt.Fprintf(gz, `{"action":"CREATE_MESSAGE","data":{"message_id":"fragmented","data_base64":"%s"}}`, bytes.Repeat([]byte("A"), 65536))
	require.NoError(t, err)
	err = gz.Close()
	require.NoError(t, err)
	client, args := testPeer(t, ctx, "fragments", nil, func(c *websocket.Conn) error {
		wr, err := c.Writer(ctx, websocket.MessageBinary)
		if err != nil {
			return err
		}
		// Coder appends the final fragment in Close.
		for i := range 16384 {
			_, err = wr.Write(b.Bytes()[i*b.Len()/16384 : (i+1)*b.Len()/16384])
			if err != nil {
				return err
			}
		}
		return wr.Close()
	})
	delivered := errors.New("delivered")
	err = client.Loop(ctx, blazeTestListener(func(m MessageView) error {
		args["id"] = m.MessageId
		args["length"] = len(m.DataBase64)
		return delivered
	}))
	require.ErrorIs(t, err, delivered)
	checkNode(t, args)
}

func TestBlazeNodeParityHeartbeat(t *testing.T) {
	// Delay the first Pong across two ticks. There must be only one pending
	// tick, so the third Ping has to wait for the next interval.
	const period = 200 * time.Millisecond
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	times := make(chan time.Time, 10)
	options := &websocket.AcceptOptions{OnPingReceived: func(_ context.Context, payload []byte) bool {
		times <- time.Now()
		if string(payload) == "1" {
			time.Sleep(2*period + period/4)
		}
		return true
	}}
	client, args := testPeer(t, ctx, "heartbeat", options, nil)
	conn, err := client.connectMixinBlaze(ctx)
	require.NoError(t, err)
	defer conn.CloseNow()
	go readPump(ctx, conn, client.mc)
	go blazeHeartbeat(ctx, conn, period, 10*time.Second)
	next := func() time.Time {
		select {
		case stamp := <-times:
			return stamp
		case <-ctx.Done():
			t.Fatal(ctx.Err())
			return time.Time{}
		}
	}
	first, second, third := next(), next(), next()
	_ = conn.CloseNow()
	require.Greater(t, second.Sub(first), 2*period)
	require.Greater(t, third.Sub(second), period/3)
	args["period"] = period.Milliseconds()
	checkNode(t, args)
	a, b, c := next(), next(), next()
	t.Logf("Go intervals %v, %v; Node intervals %v, %v", second.Sub(first), third.Sub(second), b.Sub(a), c.Sub(b))
	require.Greater(t, b.Sub(a), 2*period)
	require.Greater(t, c.Sub(b), period/3)
}
