package models

import (
	"encoding/json"
	"sync"
	"time"

	"github.com/nwverse/persona/server/internal/db"
	"github.com/nwverse/persona/server/internal/proto"
)

// A dispatch contributes at most one observed first turn. Keep identifiers and
// outcomes only, scoped to this manager process. No transcript text is retained.
type candidateResults struct {
	mu   sync.Mutex
	rows map[[2]string]routedTurn
}

type routedTurn struct {
	profile, tier   string
	candidate       CandidateStatsKey
	at              time.Time
	settled, failed bool
}

type turnCounts struct{ observed, failed int }

func (b *candidateResults) dispatched(row db.ModelRoutingRow) {
	if !row.Active || row.TodoID == "" || row.SessionID == "" || row.Tier == "" ||
		row.Launcher == "" || row.Model == "" || row.At.IsZero() {
		return
	}
	var detail struct {
		Machine string `json:"machine"`
	}
	if json.Unmarshal(row.Detail, &detail) != nil || detail.Machine == "" {
		return
	}
	key := [2]string{detail.Machine, row.SessionID}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.rows == nil {
		b.rows = make(map[[2]string]routedTurn)
	}
	if prior, found := b.rows[key]; found {
		if !prior.at.Before(row.At) {
			return
		}
	} else if len(b.rows) >= candidateStatsLimit {
		var oldest [2]string
		var since time.Time
		for id, v := range b.rows {
			if since.IsZero() || v.at.Before(since) {
				oldest, since = id, v.at
			}
		}
		delete(b.rows, oldest)
	}
	b.rows[key] = routedTurn{profile: row.ProfileID, tier: row.Tier, candidate: CandidateStatsKey{row.Launcher, row.Model}, at: row.At}
}

func (b *candidateResults) settled(machine, sid string, sess proto.Session) {
	key := [2]string{machine, sid}
	b.mu.Lock()
	defer b.mu.Unlock()
	row, ok := b.rows[key]
	if !ok || row.settled || sess.UpdatedAt.Before(row.at) {
		return
	}
	// Consume a settled event even if the evidence is ambiguous. A later reply
	// after an owner stop, a model switch or a quota issue is a different turn.
	delete(b.rows, key)
	if sess.Assistant || sess.Archived || sess.StartError != "" || sess.ModelFallback != nil ||
		sess.Launcher != row.candidate.Launcher || sess.Model != row.candidate.Model ||
		(sess.Status != proto.StatusDone && sess.Status != proto.StatusIdle) {
		return
	}
	text, kind := LatestTurnError(sess)
	switch {
	case kind == proto.TurnErrorTransient && (sess.TurnErrorCode == proto.TurnErrorUpstreamUnavailable || sess.TurnErrorCode == proto.TurnErrorCapacityUnavailable):
		row.failed = true
	case text != "" || kind != "" || sess.TurnErrorCode != "" || sess.FailureReason != "" || sess.LastText == "":
		return
	}
	row.settled = true
	b.rows[key] = row
}

func (b *candidateResults) counts(in TierRankInput, now time.Time) map[CandidateStatsKey]turnCounts {
	if in.Policy != CandidatePolicyPace || in.Machine == "" {
		return nil
	}
	since := now.AddDate(0, 0, -candidateStatsDays)
	b.mu.Lock()
	defer b.mu.Unlock()
	var out map[CandidateStatsKey]turnCounts
	for id, row := range b.rows {
		if row.at.Before(since) {
			delete(b.rows, id)
			continue
		}
		if !row.settled || row.at.After(now) || id[0] != in.Machine || row.profile != in.Profile || row.tier != in.Tier {
			continue
		}
		if out == nil {
			out = make(map[CandidateStatsKey]turnCounts)
		}
		v := out[row.candidate]
		v.observed++
		if row.failed {
			v.failed++
		}
		out[row.candidate] = v
	}
	return out
}
