package models

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestWorkbenchRoute(t *testing.T) {
	home := t.TempDir()
	now := time.Unix(1900000012, 0)
	base := []TierCandidate{{Launcher: "codex", Model: "standard", Effort: "high", PermissionMode: "ask"}}
	live := TierFacts{Machine: "desk", TaskDispatch: true}
	spare := workbenchOption{"backup", "max"}
	normal := workbenchOption{"standard", "high"}
	rule := workbenchRoute{Base: []workbenchOption{normal}, Choices: []workbenchOption{normal, spare}}
	write := func(r workbenchRoute, at int64) {
		d := workbenchSnapshot{Version: 1, Generated: at, Expires: at + 90, Profile: "profile", Routes: map[string]map[string]workbenchRoute{"desk": {"wb_mid": r, "wb_fast": r}}}
		b, _ := json.Marshal(d)
		if err := os.WriteFile(filepath.Join(home, "workbench-routing.json"), b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	choose := func(f TierFacts) ([]TierCandidate, time.Time, string) {
		return continuityRoute(home, "profile", "wb_mid", true, f, base, now)
	}
	assertDefault := func(f TierFacts) {
		choices, hold, reason := choose(f)
		if len(choices) != 1 || choices[0].Model != "standard" || !hold.IsZero() || reason != "" {
			t.Fatal("unexpected override")
		}
	}
	assertDefault(live)
	write(rule, now.Unix()-91)
	assertDefault(live)
	write(rule, now.Unix()+7)
	assertDefault(live)
	write(rule, now.Unix())
	for _, f := range []TierFacts{{Machine: "desk"}, {Machine: "other", TaskDispatch: true}, {Machine: "desk", TaskDispatch: true, Model: "fixed"}, {Machine: "desk", TaskDispatch: true, Launcher: "explicit"}, {Machine: "desk", TaskDispatch: true, Keep: &TierKeep{}}, {Machine: "desk", TaskDispatch: true, ScheduledChat: true}, {Machine: "desk", TaskDispatch: true, Profile: &ModelProfile{}}} {
		assertDefault(f)
	}
	choices, _, r := choose(live)
	if r != "availability" || len(choices) != 2 || choices[1].PermissionMode != "ask" {
		t.Fatal(r, choices)
	}
	rule.Choices = []workbenchOption{spare, normal}
	write(rule, now.Unix())
	if v, _, _ := choose(live); v[0].Model != "backup" {
		t.Fatal(v)
	}
	rule.Choices = nil
	rule.Hold = now.Unix() + 60
	write(rule, now.Unix())
	if _, h, r := choose(live); r != "wait" || h.Unix() != rule.Hold {
		t.Fatal(r, h)
	}
	rule.Base = []workbenchOption{{"different", "high"}}
	write(rule, now.Unix())
	assertDefault(live)
	rule.Base = []workbenchOption{normal}
	rule.Hold = 0
	rule.Slot = now.Unix() - 10
	rule.Until = rule.Slot + 600
	rule.Offer = &spare
	rule.Choices = []workbenchOption{normal}
	write(rule, now.Unix())
	if _, _, r := continuityRoute(home, "profile", "wb_fast", true, live, base, now); r != "" {
		t.Fatal("light upgrade")
	}
	var wg sync.WaitGroup
	var n atomic.Int32
	assertDefault(live)
	for index := range 16 {
		wg.Go(func() {
			facts := live
			facts.DispatchTaskID = "work-" + strconv.Itoa(index)
			if v, _, r := choose(facts); r == "surplus" && v[0].Model == "backup" {
				n.Add(1)
				if next, _, reason := choose(facts); reason != "surplus" || next[0].Model != "backup" {
					t.Error("the task lost its own reservation on the second admission pass")
				}
			}
		})
	}
	wg.Wait()
	if n.Load() != 1 {
		t.Fatalf("granted %d upgrades", n.Load())
	}
	assertDefault(live)
	rule.Choices = []workbenchOption{{"unsafe option", "max"}}
	write(rule, now.Unix())
	assertDefault(live)
}
