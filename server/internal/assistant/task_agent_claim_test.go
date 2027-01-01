package assistant

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/nwverse/persona/server/internal/db"
)

func TestTaskAgentClaim(t *testing.T) {
	todoStores(t, func(t *testing.T, e *todoEnv, _ *db.DB) {
		e.sessions("server", scopeListed()...)
		first, second := e.create("First"), e.create("Second")
		path := func(id string) string { return "/api/v1/tasks/" + id + "/agents/server/s1/claim" }
		caps := "/api/v1/tasks/agent-binding/capabilities"
		var probe struct {
			Manager   string
			Supported bool `json:"bind_if_unlinked"`
		}
		if w := e.do("GET", caps, ""); w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &probe) != nil || !probe.Supported || probe.Manager != string(e.s.taskManagerID()) {
			t.Fatalf("capability probe: %d %s", w.Code, w.Body)
		}
		if w := e.doAs("answer", "GET", caps, ""); w.Code != http.StatusForbidden {
			t.Fatalf("read-only probe allowed: %d", w.Code)
		}
		if w := e.doAs("answer", "PUT", path(first.ID), ""); w.Code != http.StatusForbidden {
			t.Fatalf("read-only write allowed: %d", w.Code)
		}
		if w := e.do("PUT", strings.Replace(path(first.ID), "/s1/", "/unknown/", 1), ""); w.Code != http.StatusConflict {
			t.Fatalf("unlisted session: %d", w.Code)
		}
		results := make(chan int, 2)
		for _, id := range []string{first.ID, second.ID} {
			go func() { results <- e.do("PUT", path(id), "").Code }()
		}
		a, b := <-results, <-results
		if a > b {
			a, b = b, a
		}
		if a != http.StatusOK || b != http.StatusConflict {
			t.Fatalf("simultaneous claims: %d, %d", a, b)
		}
		owner, ok := e.s.openTodoOfAgent("server", "s1")
		if !ok {
			t.Fatal("no winner")
		}
		loser := first.ID
		if loser == owner.ID {
			loser = second.ID
		}
		if w := e.do("PUT", path(loser), ""); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "agent_already_linked") {
			t.Fatalf("second claim: %d %s", w.Code, w.Body)
		}
		if got, ok := e.s.openTodoOfAgent("server", "s1"); !ok || got.ID != owner.ID || len(todoNow(e.s, loser).Agents) != 0 {
			t.Fatal("losing claim changed task ownership")
		}
		e.must("PUT", strings.TrimSuffix(path(loser), "/claim"), "")
		if got, ok := e.s.openTodoOfAgent("server", "s1"); !ok || got.ID != loser {
			t.Fatal("ordinary move must keep working")
		}
	})
}
