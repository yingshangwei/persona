package assistant

import (
	"errors"
	"net/http"

	"github.com/nwverse/persona/server/internal/apierr"
	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/i18n"
	"github.com/nwverse/persona/server/internal/proto"
)

var errTaskAgentTaken = errors.New("session already linked to a task")

// A distinct route keeps a rolling upgrade from treating a conditional link as the
// original, unconditional move. The manager also answers the probe before a client
// creates a new task for the session.
func installTaskAgentClaim(s *Service) {
	s.handleTask(assistantwire.RouteTaskBindingCapabilities, func(w http.ResponseWriter, r *http.Request) {
		if !fullRole(r) {
			apierr.Write(w, http.StatusForbidden, i18n.Err("http-status.forbidden"))
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		apierr.WriteJSON(w, map[string]any{"manager": s.taskManagerID(), "bind_if_unlinked": true, "owner_result_receipts": true})
	})
	s.handleTask(assistantwire.RouteTaskClaimAgent, func(w http.ResponseWriter, r *http.Request) {
		if !fullRole(r) {
			apierr.Write(w, http.StatusForbidden, i18n.Err("http-status.forbidden"))
			return
		}
		ctx := r.Context()
		id, mid, sid := r.PathValue("id"), r.PathValue("mid"), r.PathValue("sid")
		if err := s.ensureTodosLoaded(ctx); err != nil {
			apierr.Write(w, http.StatusServiceUnavailable, errTodosUnavailable)
			return
		}
		if row, ok := s.todoNow(id); !ok {
			writeTaskNotFound(w)
			return
		} else if row.DoneAt != nil {
			apierr.Write(w, http.StatusConflict, i18n.Err("assistant-feishu_cards.already_handled"))
			return
		}
		c, found, err := s.sessionNow(ctx, mid, sid)
		if err != nil || !found || c.SessionID != sid || c.MachineID != "" && c.MachineID != mid || c.Manager != "" && c.Manager != string(s.taskManagerID()) ||
			c.Assistant || c.IsSubagent || c.IsSubtask() || c.IsDeleted() || c.Archived || c.Starting || c.AwaitingFirstMessage || c.StartError != "" || c.ReadOnlyReason != "" {
			apierr.WriteCode(w, http.StatusConflict, "agent_not_listed", i18n.Err("assistant-todos.agent_not_listed"))
			return
		}
		err = s.linkTodoAgentMembership(ctx, id, mid, sid, c.Title, c.Cwd, c.Agent, "", "manual", "", todoAgentLinkMode{claim: &c})
		if errors.Is(err, errTaskAgentTaken) {
			apierr.WriteCode(w, http.StatusConflict, "agent_already_linked", err)
			return
		}
		if err != nil {
			todoErr(w, err)
			return
		}
		s.superviseLinkedTodo(ctx, id)
		apierr.WriteJSON(w, map[string]any{"ok": true})
	})
}

// The caller holds the task membership writer lock until both storage and the
// in-memory index have been updated. Storage repeats the ownership check inside
// the membership transaction. Respect aliases and prior dismissals on the target.
func taskAgentClaimConflict(s *Service, id, mid string, row proto.Session) bool {
	s.todos.mu.RLock()
	defer s.todos.mu.RUnlock()
	for key := range s.todos.activeBySession {
		if key[0] == mid && sessionNamesID(row, key[1]) {
			return true
		}
	}
	if current := s.todos.todos[id]; current != nil {
		for _, a := range current.Agents {
			if a.MachineID == mid && sessionNamesID(row, a.SessionID) {
				return true
			}
		}
	}
	return false
}
