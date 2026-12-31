//go:build !assistant_shard || assistant_supervise

package assistant

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/nwverse/persona/server/internal/devicewire"
	"github.com/nwverse/persona/server/internal/nodeproto"
	"github.com/nwverse/persona/server/internal/rpc"
)

func TestStartRetryTransportHandover(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want bool
	}{
		{"draining", fmt.Errorf("dispatch: %w", rpc.ErrSuspended), true},
		{"reconnecting", &rpc.Error{Code: devicewire.CodeNodeReconnecting}, true},
		{"restarting", &rpc.Error{Code: nodeproto.CodeRestarting}, true},
		{"explicit unknown", &rpc.Error{Code: devicewire.CodeNodeReconnecting, Data: json.RawMessage(`{"delivered":"unknown"}`)}, false},
		{"already received", &rpc.Error{Code: nodeproto.CodeRestarting, Data: json.RawMessage(`{"delivered":"yes"}`)}, false},
		{"local cancel", fmt.Errorf("start: %w", context.Canceled), false},
		{"remote cancel", &rpc.Error{Message: context.Canceled.Error()}, false},
		{"permission denied", &rpc.Error{Code: "forbidden", Message: "busy"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := autoRetryableStart(tc.err); got != tc.want {
				t.Fatalf("retryable = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestStartRetryDrainingTransportRecoversOnce(t *testing.T) {
	s, f, _ := failedStartReviewService(t, false)
	todo := autoRetryTask(t, s, f, rpc.ErrSuspended, 1)
	if len(todo.Agents) != 1 || todo.StartError != "" || startCount(f) != 2 {
		t.Fatalf("linked %d agents in %d starts, want one agent after one retry (error %q)", len(todo.Agents), startCount(f), todo.StartError)
	}
}

func TestStartRetryNeverRedeliversUnknownWrites(t *testing.T) {
	for _, cause := range []error{
		rpc.ErrDropped,
		&rpc.Error{Message: "service unavailable", Data: json.RawMessage(`{"delivered":"unknown"}`)},
		&rpc.Error{Message: "busy", Data: json.RawMessage(`{"delivered":"yes"}`)},
		context.DeadlineExceeded,
	} {
		t.Run(cause.Error(), func(t *testing.T) {
			s, f, _ := failedStartReviewService(t, false)
			task := pendingRecoveryTask(t, s, "plan_test")
			task.startSince = time.Now()
			task.StartOpID = "op_test"
			s.startAutoRetry = []time.Duration{0, 0}
			var cancels []context.CancelFunc
			_, _, _, got := s.autoRetryStart(t.Context(), &task, false, "", "", cause, &cancels)
			for _, cancel := range cancels {
				cancel()
			}
			if !errors.Is(got, cause) || startCount(f) != 0 {
				t.Fatalf("result %v, dispatched %d times", got, startCount(f))
			}
		})
	}
}

func TestStartRetryIgnoresClosedThenReopenedTask(t *testing.T) {
	s, f, _ := failedStartReviewService(t, false)
	task := pendingRecoveryTask(t, s, "plan_reopen")
	task.startSince = time.Now().Add(-time.Second)
	env := &todoEnv{t: t, s: s, f: f}
	env.must("PATCH", "/api/v1/todos/"+task.TodoID, `{"done":true}`)
	if err := s.reopenTodo(t.Context(), task.TodoID); err != nil {
		t.Fatal(err)
	}
	s.startAutoRetry = []time.Duration{0}
	var cancels []context.CancelFunc
	_, _, _, err := s.autoRetryStart(t.Context(), &task, false, "", "", rpc.ErrSuspended, &cancels)
	for _, cancel := range cancels {
		cancel()
	}
	if !errors.Is(err, rpc.ErrSuspended) || startCount(f) != 0 {
		t.Fatalf("stale retry result %v, dispatched %d times", err, startCount(f))
	}
}
