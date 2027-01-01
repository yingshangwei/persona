//go:build !assistant_shard || assistant_task

package assistant

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/db"
)

func TestTaskResultReceiptIndependent(t *testing.T) {
	todoStores(t, func(t *testing.T, e *todoEnv, _ *db.DB) {
		enableCoreTaskReads(t, e.s)
		parent := createLegacyTask(t, e, "Parent project")
		e.sessions("server", scopeListed()...)
		e.must("PUT", "/api/v1/tasks/"+parent.ID+"/agents/server/s1/claim", "{}")
		makeResult := func(title, letter, kind string) Todo {
			payload, _ := json.Marshal(map[string]string{"title": title, "notes": "Report version 1", "audience": "human", "waiting_kind": kind, "waiting_on": resultRefPrefix + strings.Repeat(letter, 32)})
			result := decodeTaskReply[assistantwire.TaskWriteReply](t, e.must("POST", "/api/v1/tasks", string(payload))).Task
			id := result.ID.String()
			e.must(http.MethodPatch, "/api/v1/tasks/"+id, `{"part_of":"`+parent.ID+`"}`)
			td, _ := e.s.todoNow(id)
			if !pendingResultReceipt(td) || td.PartOf != parent.ID {
				t.Fatalf("not a review: %q %q %q %q", td.ItemType, td.WaitingKind, td.Audience, td.PartOf)
			}
			return td
		}
		second := makeResult("Second finished first", "b", "owner_action")
		first := makeResult("First finished later", "a", "owner_action")
		decision := makeResult("What next?", "c", "owner_decision")
		check := func(want ...Todo) {
			t.Helper()
			list := decodeTaskReply[struct {
				Tasks []assistantwire.TaskSummary `json:"tasks"`
			}](t, e.must("GET", "/api/v1/tasks?filter=needs_you", ""))
			seen := make(map[string]assistantwire.CoreTaskPhase)
			for _, v := range list.Tasks {
				seen[v.ID.String()] = v.Phase
			}
			for _, td := range want {
				phase := assistantwire.CoreTaskPhasePendingReview
				if td.WaitingKind == "owner_decision" {
					phase = assistantwire.CoreTaskPhaseNeedsYou
				}
				if seen[td.ID] != phase {
					t.Fatalf("missing %s in %v", td.Title, seen)
				}
			}
			for _, td := range []Todo{first, second, decision} {
				live, _ := e.todo(td.ID)
				if live.DoneAt != nil && seen[td.ID] != "" {
					t.Fatal("closed result still in queue")
				}
			}
			live, _ := e.todo(parent.ID)
			if live.DoneAt != nil || len(live.Agents) != 1 || live.Agents[0].SessionID != "s1" {
				t.Fatal("parent or worker changed")
			}
		}
		post := func(td Todo, role, action, note string, status int) {
			t.Helper()
			in, _ := json.Marshal(resultReceiptInput{Action: action, Text: note, Version: td.WaitingOn, Updated: td.UpdatedAt})
			r := e.doAs(role, http.MethodPost, "/api/v1/tasks/"+td.ID+"/result-receipt", string(in))
			if r.Code != status {
				t.Fatalf("%s %s wanted %d got %d: %.160s", td.Title, action, status, r.Code, r.Body.String())
			}
		}
		check(first, second, decision)
		post(first, "answer", "ack", "", 403)
		post(first, "", "record", "nothing", 409)
		post(parent, "", "ack", "", 409)
		post(first, "", "comment", "Needs a footnote", 200)
		post(first, "", "comment", "Needs a footnote", 409)
		post(first, "", "ack", "", 409)
		updated, _ := e.todo(first.ID)
		if strings.Count(updated.Notes, "Needs a footnote") != 1 || updated.DoneAt != nil {
			t.Fatal("comment changed disposition")
		}
		check(first, second, decision)
		post(second, "", "ack", "", 200)
		post(second, "", "ack", "", 409)
		check(first, decision)
		post(decision, "", "ack", "", 409)
		post(decision, "", "record", "", 400)
		post(decision, "", "record", "Leave as is", 200)
		check(first)
		post(updated, "", "ack", "", 200)
		check()
	})
}

func TestTaskResultReceiptNotALegacyWait(t *testing.T) {
	now := time.Now()
	seed := Todo{ID: "t", ItemType: db.ItemTypeTask, WaitingKind: db.WaitingKindOwnerAction,
		Audience: db.AudienceHuman, WaitingOn: resultRefPrefix + strings.Repeat("a", 32)}
	for _, change := range []func(*Todo){
		func(t *Todo) { t.WaitingOn = "ordinary wait" },
		func(t *Todo) { t.Audience = "" },
		func(t *Todo) { t.DoneAt = &now },
		func(t *Todo) { t.Origin = "another" },
		func(t *Todo) { t.Supervision = &Supervision{} },
		func(t *Todo) { t.WaitingKind = db.WaitingKindExternal },
		func(t *Todo) { t.Agents = []TodoAgent{{SessionID: "worker"}} },
	} {
		item := seed
		change(&item)
		if pendingResultReceipt(item) {
			t.Fatal("unrelated task became review")
		}
	}
}
