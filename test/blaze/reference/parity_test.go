// Loaded by run.mjs as a Go test overlay. Reuse the reference SDK's own peer,
// credentials and wire decoder so the Node implementation cannot set expectations.
package bot

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type parityListener struct {
	blazeTestListener
	ack bool
}

func (l *parityListener) SyncAck() bool { return l.ack }

func TestBlazeNodeParity(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	user, key := newTestSafeUser(t.Name())
	extra := strings.Repeat("[", 8000) + `"detail"` + strings.Repeat("]", 8000)
	stream := make(chan []BlazeMessage, 3)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertTestRequestAuthentication(t, r, nil, user, key.Public().(ed25519.PublicKey))
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{blazeSubprotocol}})
		if !assert.NoError(t, err) {
			return
		}
		defer conn.CloseNow()
		var frames []BlazeMessage
		defer func() { stream <- frames }()
		for {
			typ, rd, err := conn.Reader(ctx)
			if err != nil {
				return
			}
			assert.Equal(t, websocket.MessageBinary, typ)
			var m BlazeMessage
			err = decodeBlazeMessage(rd, &m)
			if !assert.NoError(t, err) {
				return
			}
			id := m.Id
			assert.NotEmpty(t, id)
			m.Id = ""
			if m.Action == createMessageAction && m.Params["message_id"] != "explicit" {
				assert.NotEmpty(t, m.Params["message_id"])
				m.Params["message_id"] = "<random>"
			}
			frames = append(frames, m)
			if m.Params["data_base64"] == base64.RawURLEncoding.EncodeToString([]byte("denied")) {
				// Deep error details must not mask the API rejection when it reaches the caller.
				raw := fmt.Sprintf(`{"ID":%q,"Error":{"Code":403,"Status":202,"Description":"denied","Extra":%s}}`, id, extra)
				err = conn.Write(ctx, websocket.MessageBinary, packedJSON(t, raw))
				if !assert.NoError(t, err) {
					return
				}
				continue
			}
			err = writeBlazeTestMessage(t, conn, BlazeMessage{Id: id})
			if !assert.NoError(t, err) {
				return
			}
			if m.Action == "LIST_PENDING_MESSAGES" {
				for _, mid := range []string{"read", "skip", "denied"} {
					data := MessageView{MessageId: mid, ConversationId: "c", UserId: "u", Category: "PLAIN_TEXT"}
					err = writeBlazeTestMessage(t, conn, BlazeMessage{Action: createMessageAction, Data: mustJSON(t, data)})
					if !assert.NoError(t, err) {
						return
					}
				}
			}
		}
	}))
	defer server.Close()
	client := blazeClientForTestServer(t, server)
	listener := &parityListener{}
	listener.blazeTestListener = func(msg MessageView) error {
		listener.ack = msg.MessageId == "read"
		if !listener.ack {
			return client.SendPlainText(ctx, msg, msg.MessageId)
		}
		for _, err := range []error{
			client.SendMessage(ctx, "c", "u", "explicit", "PLAIN_TEXT", "hello", "rep"),
			client.SendPlainText(ctx, msg, "你好"),
			client.SendPost(ctx, msg, "post"),
			client.SendRecallMessage(ctx, "c", "u", "m"),
			client.SendContact(ctx, "c", "u", "contact"),
			client.SendAppCard(ctx, "c", "u", "<Title>", "desc\u2028", "https://example.org?a=1&b=2", "icon"),
			client.SendAppButton(ctx, "c", "u", "label", "action", "#fff"),
			client.SendGroupAppButton(ctx, "c", "u", []*AppButtonView{{Label: "label", Action: "action", Color: "#fff"}, {Label: "only label"}}),
		} {
			if err != nil {
				return err
			}
		}
		return nil
	}
	err := client.Loop(ctx, listener)
	var denied Error
	require.ErrorAs(t, err, &denied)
	require.Equal(t, 403, denied.Code)
	require.Equal(t, extra, string(mustJSON(t, denied.Extra)))
	receive := func() []BlazeMessage {
		select {
		case trace := <-stream:
			return trace
		case <-ctx.Done():
			t.Fatal("missing peer transcript")
			return nil
		}
	}
	expected := receive()
	require.Len(t, expected, 12)
	require.Equal(t, "ACKNOWLEDGE_MESSAGE_RECEIPT", expected[9].Action)
	require.Equal(t, "read", expected[9].Params["message_id"])
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	args := mustJSON(t, map[string]any{
		"keys": map[string]string{
			"app_id":              user.UserId,
			"session_id":          user.SessionId,
			"session_private_key": user.SessionPrivateKey,
		},
		"url":    "wss://" + blazeUri,
		"ca":     string(ca),
		"denied": denied,
	})
	for _, file := range []string{"index.js", "index.mjs"} {
		cmd := exec.CommandContext(ctx, os.Getenv("NODE_BIN"), "test/blaze/reference/peer.mjs", file)
		cmd.Dir = os.Getenv("NODE_SDK")
		cmd.Stdin = bytes.NewReader(args)
		out, err := cmd.CombinedOutput()
		require.NoError(t, err, string(out))
		require.Equal(t, expected, receive())
		t.Logf("%s matches Go for handshake, subscription, all eight sends, listener ACK and rejection", file)
	}
}
