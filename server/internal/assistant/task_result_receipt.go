package assistant

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/nwverse/persona/server/internal/apierr"
	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/db"
	"github.com/nwverse/persona/server/internal/i18n"
)

// One independent work product, one immutable source-version reference. It is a
// human task, with the source session attached only as context (never a worker).
// The explicit namespace leaves all legacy owner waits and native asks alone.
const resultRefPrefix = "workbench-result/v1/"

func pendingResultReceipt(t Todo) bool {
	if t.DoneAt != nil || t.CancelledAt != nil || t.MergedInto != "" || t.Audience != db.AudienceHuman ||
		t.ItemType != db.ItemTypeTask || t.Origin != "" || t.PlanID != "" || t.Supervision != nil ||
		len(t.Agents) != 0 || t.StartError != "" || t.Responsible != nil || t.ExternalRun != nil ||
		(t.WaitingKind != db.WaitingKindOwnerDecision && t.WaitingKind != db.WaitingKindOwnerAction) {
		return false
	}
	version, ok := strings.CutPrefix(t.WaitingOn, resultRefPrefix)
	if !ok || len(version) != 32 {
		return false
	}
	_, err := hex.DecodeString(version)
	return err == nil
}

func projectResultReceipt(t Todo, summary *assistantwire.TaskSummary) {
	if !pendingResultReceipt(t) {
		return
	}
	summary.Idle, summary.Wait = nil, nil
	if t.WaitingKind == db.WaitingKindOwnerAction {
		summary.Phase = assistantwire.CoreTaskPhasePendingReview
	} else {
		summary.Phase = assistantwire.CoreTaskPhaseNeedsYou
	}
}

// Owner replies here only record a local receipt. No approval, tool action,
// message to a worker, or acceptance of a different task is inferred.
type resultReceiptInput struct {
	Action  string    `json:"action"`
	Text    string    `json:"text"`
	Version string    `json:"version"`
	Updated time.Time `json:"updated_at"`
}

var errStaleResult = errors.New("result review changed")

func (i resultReceiptInput) matches(t Todo) bool {
	return pendingResultReceipt(t) && i.Version == t.WaitingOn && t.UpdatedAt.Equal(i.Updated) &&
		(i.Action == "comment" || (i.Action == "ack" && t.WaitingKind == db.WaitingKindOwnerAction) ||
			(i.Action == "record" && t.WaitingKind == db.WaitingKindOwnerDecision))
}

func installTaskResultReceipt(s *Service) {
	s.handleTask(assistantwire.RouteTaskResultReceipt, func(w http.ResponseWriter, r *http.Request) {
		if !fullRole(r) || r.Header.Get(assistantwire.ExtensionHeader) != "" {
			apierr.Write(w, http.StatusForbidden, i18n.Err("http-status.forbidden"))
			return
		}
		ctx, id := r.Context(), r.PathValue("id")
		if err := s.ensureTodosLoaded(ctx); err != nil {
			apierr.Write(w, http.StatusServiceUnavailable, errTodosUnavailable)
			return
		}
		var in resultReceiptInput
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
		dec.DisallowUnknownFields()
		if dec.Decode(&in) != nil || dec.Decode(&struct{}{}) != io.EOF ||
			in.Updated.IsZero() || len(in.Text) > 4000 ||
			(in.Action != "comment" && in.Action != "ack" && in.Action != "record") ||
			(in.Action != "ack" && strings.TrimSpace(in.Text) == "") {
			apierr.Write(w, http.StatusBadRequest, errStaleResult)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		t, ok := s.todoNow(id)
		if !ok {
			writeTaskNotFound(w)
			return
		}
		stale := func() { apierr.WriteCode(w, http.StatusConflict, "result_changed", errStaleResult) }
		if !in.matches(t) {
			stale()
			return
		}
		edit := db.TodoEdit{}
		if text := strings.TrimSpace(in.Text); text != "" {
			notes := strings.TrimSpace(t.Notes) + "\n\n[" + time.Now().UTC().Format(time.RFC3339) + "] " + text
			edit.Notes = &notes
		}
		if in.Action != "comment" {
			done := true
			edit.Done = &done
		}
		saved, err := s.editTodoChecked(ctx, id, edit, true, todoBlockerBindings{}, func(live Todo) error {
			if !in.matches(live) || live.Notes != t.Notes || live.Title != t.Title || live.PartOf != t.PartOf {
				return errStaleResult
			}
			return nil
		})
		if errors.Is(err, errStaleResult) {
			stale()
			return
		}
		if err != nil {
			todoErr(w, err)
			return
		}
		apierr.WriteJSON(w, map[string]any{"ok": true, "manager": s.taskManagerID(), "id": id, "closed": saved.DoneAt != nil, "updated_at": saved.UpdatedAt})
	})
}
