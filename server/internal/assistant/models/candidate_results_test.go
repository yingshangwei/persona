package models

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/nwverse/persona/server/internal/proto"
)

type resultHost struct {
	Host
	latest proto.Session
}

func (h *resultHost) FleetOn() bool { return true }
func (h *resultHost) NodeSession(machine, sid string) (proto.Session, bool) {
	return h.latest, h.latest.MachineID == machine && h.latest.SessionID == sid
}

func TestCandidateResultsLivePicker(t *testing.T) {
	s, _ := pickerServiceL2(t, map[string]ModelTier{
		"dev": {Launcher: "fast", Model: "sample-a", Candidates: []TierCandidate{
			{Launcher: "fast", Model: "sample-a"}, {Launcher: "fast", Model: "sample-b"},
		}},
	})
	ctx := t.Context()
	f := &resultHost{Host: s.host}
	s.host = f
	pick := func() TierPick {
		p, err := s.PickTierCandidate(ctx, "dev", TierFacts{Machine: "server"})
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	first := pick()
	if first.Candidate != 0 || !first.Active || first.Policy != CandidatePolicyPace {
		t.Fatalf("initial pick: %+v", first)
	}
	for n := range 5 {
		row := ModelRoutingOf(first, "server")
		row.TodoID = fmt.Sprintf("todo_%d", n)
		row.SessionID = fmt.Sprintf("session_%d", n)
		s.RecordModelRouting(ctx, row)
		sess := proto.Session{MachineID: "server", SessionID: row.SessionID, UpdatedAt: row.At.Add(time.Nanosecond), Status: proto.StatusDone, Launcher: row.Launcher, Model: row.Model, LastText: "sample answer"}
		if n%2 == 0 {
			sess.TurnErrorKind = proto.TurnErrorTransient
			sess.TurnErrorCode = proto.TurnErrorUpstreamUnavailable
			sess.TurnError = "upstream unavailable"
		}
		f.latest = sess
		s.LauncherLimitTurnSettled(ctx, "server", row.SessionID)
		s.LauncherLimitTurnSettled(ctx, "server", row.SessionID)
		if n == 3 && pick().Candidate != 0 {
			t.Fatal("sparse evidence changed the choice")
		}
	}
	got := pick()
	if len(got.Scores) != 2 || got.Scores[0].ObservedTurns != 5 || got.Scores[0].FailedTurns != 3 || got.Candidate != 1 || got.Reason != DispatchScore {
		t.Fatalf("expected second candidate after three failures in five, got %+v", got)
	}
	explicit, err := s.PickTierCandidate(ctx, "dev", TierFacts{Machine: "server", Model: "sample-a"})
	if err != nil || explicit.Tier.Model != "sample-a" {
		t.Fatalf("explicit model changed: %+v %v", explicit, err)
	}
	var detail ModelRoutingDetail
	if err := json.Unmarshal(ModelRoutingOf(got, "server").Detail, &detail); err != nil || len(detail.Scores) != 2 || detail.Scores[0].FailedTurns != 3 {
		t.Fatalf("missing routing evidence: %+v %v", detail, err)
	}
	kept, err := s.PickTierCandidate(ctx, "dev", TierFacts{Machine: "server", Keep: &TierKeep{Prev: TaskDispatch{Tier: "dev", Launcher: "fast", Model: "sample-a", Of: 2}}})
	if err != nil || kept.Candidate != 0 || kept.Reason != DispatchKept {
		t.Fatalf("continuation changed: %+v %v", kept, err)
	}
}

func TestCandidateResultsEvidence(t *testing.T) {
	at := time.Now()
	in := TierRankInput{Profile: "sample", Tier: "dev", Machine: "server", Policy: CandidatePolicyPace}
	row := ModelRoutingOf(TierPick{Profile: in.Profile, Active: true, Name: in.Tier, Tier: ModelTier{Launcher: "sample", Model: "m"}}, in.Machine)
	row.TodoID, row.SessionID, row.At = "todo", "session", at
	base := proto.Session{Launcher: row.Launcher, Model: row.Model, Status: proto.StatusDone, UpdatedAt: at, LastText: "answer"}
	for _, mutate := range []func(*proto.Session){
		func(s *proto.Session) { s.Model = "other" },
		func(s *proto.Session) { s.Launcher = "other" },
		func(s *proto.Session) { s.TurnErrorKind = proto.TurnErrorStopped },
		func(s *proto.Session) { s.TurnErrorKind = proto.TurnErrorUsageLimit },
		func(s *proto.Session) { s.TurnErrorKind = proto.TurnErrorUser },
		func(s *proto.Session) { s.TurnErrorCode = proto.TurnErrorNotLoggedIn },
		func(s *proto.Session) { s.Status = proto.StatusInterrupted },
		func(s *proto.Session) { s.LastText = "" },
	} {
		var b candidateResults
		b.dispatched(row)
		sess := base
		mutate(&sess)
		b.settled(in.Machine, row.SessionID, sess)
		b.settled(in.Machine, row.SessionID, base)
		if len(b.counts(in, at)) != 0 {
			t.Fatalf("counted ambiguous evidence: %+v", sess)
		}
	}
	var b candidateResults
	trial := row
	trial.Active = false
	b.dispatched(trial)
	b.settled(in.Machine, row.SessionID, base)
	if len(b.counts(in, at)) != 0 {
		t.Fatal("counted dry run")
	}
	b.dispatched(row)
	b.settled(in.Machine, row.SessionID, base)
	if len(b.counts(in, at)) != 1 {
		t.Fatal("missing success")
	}
	for _, modify := range []func(*TierRankInput){
		func(i *TierRankInput) { i.Machine = "other" },
		func(i *TierRankInput) { i.Tier = "other" },
		func(i *TierRankInput) { i.Profile = "other" },
		func(i *TierRankInput) { i.Policy = CandidatePolicyOrdered },
	} {
		changed := in
		modify(&changed)
		if len(b.counts(changed, at)) != 0 {
			t.Fatalf("escaped scope: %+v", changed)
		}
	}
	if len(b.counts(in, at.AddDate(0, 0, candidateStatsDays+1))) != 0 {
		t.Fatal("used expired sample")
	}
}

func TestCandidateResultsRespectPolicyAndEligibility(t *testing.T) {
	first := ScoreInput{Index: 0, Launcher: "sample", Model: "first", Usable: true}
	second := ScoreInput{Index: 1, Launcher: "sample", Model: "other", Usable: true}
	opts := ScoreOptions{turns: map[CandidateStatsKey]turnCounts{{"sample", "first"}: {observed: 10, failed: 10}}}
	check := func(label, policy string, a, b ScoreInput, want int) {
		t.Helper()
		got := ScoreCandidatesWithOptions([]ScoreInput{a, b}, CandidateStats{}, policy, opts)
		if got.Index != want {
			t.Fatalf("%s chose %d, want %d", label, got.Index, want)
		}
	}
	check("rank by outcomes", CandidatePolicyPace, first, second, 1)
	check("honor ordering", CandidatePolicyOrdered, first, second, 0)
	blocked := second
	blocked.Usable = false
	check("unavailable", CandidatePolicyPace, first, blocked, 0)
	exhausted := second
	exhausted.Headroom = candidateHeadroom{Known: true, H: 0}
	check("over quota", CandidatePolicyPace, first, exhausted, 0)
	first.Stats = CandidateStats{N: 50, MinutesP50: 5, FirstPass: 1}
	second.Stats = CandidateStats{N: 50, MinutesP50: 60, FirstPass: 0}
	check("retain quality and time", CandidatePolicyPace, first, second, 0)
}
