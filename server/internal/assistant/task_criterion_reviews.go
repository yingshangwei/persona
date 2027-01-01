package assistant

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/nwverse/persona/server/internal/apierr"
	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/db"
	"github.com/nwverse/persona/server/internal/i18n"
)

// The original report, author and evidence stay on TodoCriterion. Only the owner
// can add to this separate journal on the existing, persisted review round.
type ownerCriterionReview struct {
	Op        string    `json:"op"`
	Action    string    `json:"action"`
	AskedAt   string    `json:"asked_at"`
	Criterion string    `json:"criterion"`
	Revision  string    `json:"revision"`
	Text      string    `json:"text,omitempty"`
	At        time.Time `json:"at"`
}

type ownerCriterionView struct {
	db.TodoCriterion
	Revision string                 `json:"revision"`
	CanPass  bool                   `json:"can_pass"`
	Passed   bool                   `json:"passed"`
	History  []ownerCriterionReview `json:"history,omitempty"`
}

type ownerReviewView struct {
	ID       string                      `json:"id"`
	Manager  assistantwire.TaskManagerID `json:"manager"`
	AskedAt  string                      `json:"asked_at"`
	Items    []ownerCriterionView        `json:"items"`
	Complete bool                        `json:"complete"`
}

type ownerReviewInput struct {
	Action   string `json:"action"`
	Op       string `json:"op"`
	AskedAt  string `json:"asked_at"`
	Revision string `json:"revision"`
	Text     string `json:"text"`
}

type requireOwnerCriteria struct{}

var errCriterionReviewChanged = errors.New("criterion review is incomplete or has changed")

func writeCriterionReviewChanged(w http.ResponseWriter) {
	apierr.WriteCode(w, http.StatusConflict, "criterion_review_changed", errCriterionReviewChanged)
}

func ownerReviewOf(t Todo, at time.Time) ownerReviewView {
	out := ownerReviewView{ID: t.ID, AskedAt: at.UTC().Format(timeKeyLayout), Items: []ownerCriterionView{}}
	review := ownerDeliveryReview(t.Supervision)
	if review == nil || review.DeliveryRecheck != nil || review.Cannot || t.DoneAt != nil || t.Supervision.state(t) != reviewUserCheck {
		return out
	}
	rows := db.AlignTodoCriteria(t.Supervision.DoneWhen, t.Supervision.Criteria)
	out.Complete = len(rows) > 0
	for i, raw := range rows {
		c := criterionView(t, raw)
		// The version includes the checked evidence and scope. Timestamps of repeated
		// provider polls are not a new delivery if all observed facts are unchanged.
		identity := c
		identity.Artifacts = append([]assistantwire.CriterionArtifact(nil), c.Artifacts...)
		stale := false
		for j, a := range identity.Artifacts {
			identity.Artifacts[j].ObservedAt = ""
			stale = stale || a.Stale
		}
		bytes, _ := json.Marshal([]any{t.ID, review.At, out.AskedAt, t.Supervision.DoneWhen, i, identity})
		item := ownerCriterionView{TodoCriterion: c, Revision: fmt.Sprintf("%x", sha256.Sum256(bytes)),
			CanPass: c.State == "met" && !stale && !c.ReturnPending && (strings.TrimSpace(c.Evidence) != "" || len(c.Artifacts) > 0)}
		for _, prior := range t.Supervision.Reviews {
			for _, entry := range prior.OwnerReviews {
				if entry.Criterion != c.Criterion {
					continue
				}
				item.History = append(item.History, entry)
				if prior.At.Equal(review.At) && entry.Action == "pass" && entry.Revision == item.Revision && entry.AskedAt == out.AskedAt && item.CanPass {
					item.Passed = true
				}
			}
		}
		out.Complete = out.Complete && item.Passed
		out.Items = append(out.Items, item)
	}
	return out
}

// A task entered into individual review may not be closed by a stale whole-task
// Pass on a different device. A comment alone does not start individual approval.
func ownerCriteriaComplete(ctx context.Context, t Todo, at time.Time) bool {
	required, _ := ctx.Value(requireOwnerCriteria{}).(bool)
	if r := ownerDeliveryReview(t.Supervision); r != nil && !required {
		for _, v := range r.OwnerReviews {
			if v.Action == "pass" && v.AskedAt == at.UTC().Format(timeKeyLayout) {
				required = true
				break
			}
		}
	}
	return !required || ownerReviewOf(t, at).Complete
}

func installTaskCriterionReviews(s *Service) {
	handle := func(w http.ResponseWriter, r *http.Request) {
		if !fullRole(r) {
			apierr.Write(w, http.StatusForbidden, i18n.Err("http-status.forbidden"))
			return
		}
		ctx, id := r.Context(), r.PathValue("id")
		w.Header().Set("Cache-Control", "no-store")
		if err := s.ensureTodosLoaded(ctx); err != nil {
			apierr.Write(w, http.StatusServiceUnavailable, errTodosUnavailable)
			return
		}
		var in ownerReviewInput
		writing := r.Method == http.MethodPost
		if writing {
			dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
			dec.DisallowUnknownFields()
			if dec.Decode(&in) != nil || dec.Decode(&struct{}{}) != io.EOF || in.AskedAt == "" || len(in.Text) > 4000 {
				apierr.Write(w, http.StatusBadRequest, errCriterionReviewChanged)
				return
			}
			if in.Action == "finish" {
				guarded := context.WithValue(withOwnerDecisionAnswer(ctx), requireOwnerCriteria{}, true)
				result, err := s.acceptTryFromApp(guarded, id, in.AskedAt)
				if err != nil || !result.taken {
					writeCriterionReviewChanged(w)
					return
				}
				apierr.WriteJSON(w, acceptRouteReply{OK: true, StillRunning: result.stillRunning.stillRunning()})
				return
			}
			in.Text = strings.TrimSpace(in.Text)
			if in.Op == "" || len(in.Op) > 80 || len(in.Revision) != 64 || !(in.Action == "pass" && in.Text == "" || in.Action == "comment" && in.Text != "") {
				apierr.Write(w, http.StatusBadRequest, errCriterionReviewChanged)
				return
			}
		}
		s.reviewDismissals.actions.acquire(id)
		defer s.reviewDismissals.actions.release(id)
		a, err := s.acceptAskLocked(id)
		if err != nil {
			apierr.Write(w, http.StatusServiceUnavailable, errTodosUnavailable)
			return
		}
		task, ok := s.todoNow(id)
		if !ok {
			writeTaskNotFound(w)
			return
		}
		if a == nil || a.AskedAt.IsZero() || a.Outcome != "" || a.Conclusion || !a.AcceptedAt.IsZero() || acceptAskStale(a, task) {
			writeCriterionReviewChanged(w)
			return
		}
		at := a.AskedAt
		if writing {
			var entry ownerCriterionReview
			var replay bool
			guard := func(cur Todo) bool {
				if acceptAskStale(a, cur) {
					return false
				}
				snapshot := ownerReviewOf(cur, at)
				if snapshot.AskedAt != in.AskedAt {
					return false
				}
				for _, item := range snapshot.Items {
					for _, event := range item.History {
						if event.Op == in.Op {
							replay = event.Revision == in.Revision && event.AskedAt == in.AskedAt && event.Action == in.Action && event.Text == in.Text
							return false
						}
					}
					if item.Revision == in.Revision && (in.Action == "comment" || item.CanPass && !item.Passed) {
						entry = ownerCriterionReview{Op: in.Op, Action: in.Action, AskedAt: in.AskedAt, Criterion: item.Criterion, Revision: item.Revision, Text: in.Text, At: time.Now().UTC()}
					}
				}
				return entry.Op != ""
			}
			_, changed, err := s.updateSupervisionGuarded(ctx, id, guard, func(v *Supervision) bool {
				review := ownerDeliveryReview(v)
				if review == nil {
					return false
				}
				review.OwnerReviews = append(review.OwnerReviews, entry)
				return true
			})
			if err != nil {
				apierr.Write(w, http.StatusServiceUnavailable, errTodosUnavailable)
				return
			}
			if !changed && !replay {
				writeCriterionReviewChanged(w)
				return
			}
			task, ok = s.todoNow(id)
			if !ok {
				writeTaskNotFound(w)
				return
			}
		}
		out := ownerReviewOf(task, at)
		out.Manager = s.taskManagerID()
		apierr.WriteJSON(w, out)
	}
	s.handleTask(assistantwire.RouteTaskCriterionReviews, handle)
	s.handleTask(assistantwire.RouteTaskReviewCriterion, handle)
}
