package assistant

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestTaskOwnerCriteria(t *testing.T) {
	s, _, task := acceptedForUserCheck(t)
	url := "/api/v1/tasks/" + task.ID + "/criterion-reviews"
	do := func(method, role, body, path string, status int) ownerReviewView {
		t.Helper()
		r := asApp(httptest.NewRequest(method, path, strings.NewReader(body)))
		if role != "" {
			r.Header.Set(RoleHeader, role)
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("wanted %d on %s, got %d %s", status, body, w.Code, w.Body)
		}
		var view ownerReviewView
		if status == http.StatusOK && json.Unmarshal(w.Body.Bytes(), &view) != nil {
			t.Fatalf("unreadable snapshot %s", w.Body)
		}
		return view
	}
	get := func() ownerReviewView { return do("GET", "", "", url, 200) }
	do("GET", "answer", "", url, 403)
	v := get()
	if len(v.Items) < 2 || v.Complete {
		t.Fatalf("expected several open criteria: %+v", v)
	}
	action := func(in ownerReviewInput, status int) ownerReviewView {
		t.Helper()
		payload, _ := json.Marshal(in)
		return do("POST", "", string(payload), url, status)
	}
	finish := ownerReviewInput{AskedAt: v.AskedAt, Action: "finish"}
	action(finish, 409)
	c := v.Items[0]
	comment := ownerReviewInput{AskedAt: v.AskedAt, Action: "comment", Revision: c.Revision, Op: "note", Text: "Check the sources"}
	action(comment, 200)
	action(comment, 200)
	do("POST", "", "{\"evidence\":\"invented\"}", url, 400)
	do("POST", "answer", "{}", url, 403)
	got := get()
	if len(got.Items[0].History) != 1 || got.Items[0].Passed || got.Items[0].Evidence != c.Evidence || got.Items[0].By != c.By {
		t.Fatalf("changed report: %+v", got.Items[0])
	}
	old := ownerReviewInput{AskedAt: v.AskedAt, Action: "pass", Revision: c.Revision, Op: "p"}
	first := action(old, 200)
	if !first.Items[0].Passed || first.Complete {
		t.Fatal("partial review did not stay partial")
	}
	action(finish, 409)
	do("POST", "", `{"asked_at":"`+v.AskedAt+`"}`, "/api/v1/tasks/"+task.ID+"/accept", 409)
	if _, _, err := s.updateSupervision(t.Context(), task.ID, func(sup *Supervision) bool {
		sup.Criteria[0].Evidence = "New report"
		sup.Criteria[0].State = "not_met"
		return true
	}); err != nil {
		t.Fatal(err)
	}
	changed := get()
	if changed.Items[0].Passed || changed.Items[0].CanPass || len(changed.Items[0].History) != 2 {
		t.Fatal("old proof stayed current or lost its history")
	}
	old.Op = "stale"
	action(old, 409)
	old.Revision = changed.Items[0].Revision
	action(old, 409)
	if _, _, err := s.updateSupervision(t.Context(), task.ID, func(sup *Supervision) bool {
		sup.Criteria[0].State = "met"
		return true
	}); err != nil {
		t.Fatal(err)
	}
	current := get()
	for _, item := range current.Items {
		action(ownerReviewInput{Action: "pass", Op: item.Revision, Revision: item.Revision, AskedAt: current.AskedAt}, 200)
	}
	if !get().Complete {
		t.Fatal("missing confirmed pass")
	}
	rec := todoNow(s, task.ID)
	restored := rec
	restored.Supervision = supervisionFromRow(rec.Supervision.row(rec.ID))
	replayed := ownerReviewOf(restored, askOf(s, task.ID).AskedAt)
	if !replayed.Complete || len(replayed.Items[0].History) != 3 || replayed.Items[0].History[0].Text != comment.Text {
		t.Fatalf("review journal lost across storage roundtrip: %+v", replayed)
	}
	nextRound := ownerReviewOf(rec, time.Now().Add(time.Hour))
	if nextRound.Complete || len(nextRound.Items[0].History) == 0 {
		t.Fatal("prior round carried forward or lost history")
	}
	action(finish, 200)
	if todoNow(s, task.ID).DoneAt == nil {
		t.Fatal("whole-task confirmation did not close the task")
	}
}
