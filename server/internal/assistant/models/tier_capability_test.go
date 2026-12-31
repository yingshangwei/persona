package models

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/nwverse/persona/server/internal/assistant/launch/launchadapt"
	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/i18n"
	"github.com/nwverse/persona/server/internal/proto"
	"github.com/nwverse/persona/server/internal/rpc"
)

func taskTierCapabilityFixture(t *testing.T, candidates ...TierCandidate) (*Component, LaunchResolveReq) {
	t.Helper()
	c, h := newRoleLaunchComponent(t,
		proto.Launcher{Name: "limited", Agent: "codex", Source: "zshrc", ReadonlyUnsupported: true},
		proto.Launcher{Name: "pi", Agent: "pi", Source: "zshrc"},
	)
	tier := ModelTier{CandidatePolicy: CandidatePolicyOrdered, Candidates: candidates}
	tier.Normalize()
	putRoleLaunchProfile(t, h, map[string]ModelTier{"dev": tier})
	return c, LaunchResolveReq{EntryPoint: "task_plan", TaskDispatch: true, FailClosedReadonly: true, Lang: i18n.En,
		DraftFn: launchadapt.DraftFromTaskPlan, Draft: assistantwire.LaunchDraftInput{Machine: "box", Preset: "dev"}}
}

func TestTaskTierCapabilityFallback(t *testing.T) {
	for _, tc := range []struct {
		name, first, next, speed string
		readonly                 bool
	}{
		{"requested speed", "claude", "codex", "ultrafast", false},
		{"enforced read only", "limited", "claude", "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, req := taskTierCapabilityFixture(t, TierCandidate{Launcher: tc.first}, TierCandidate{Launcher: "missing"}, TierCandidate{Launcher: tc.next})
			req.Draft.Speed, req.Draft.ReadonlyWork = tc.speed, tc.readonly
			wire, pick, err := c.ResolveLaunch(t.Context(), req)
			if err != nil || pick == nil || pick.Candidate != 2 || wire.LegacyLauncher != tc.next || wire.Preset != "dev" || tc.readonly && wire.Capability != "readonly" || tc.speed != "" && wire.Speed != tc.speed {
				t.Fatalf("wanted %s preserving task constraints, got launcher=%q capability=%q speed=%q preset=%q error=%v", tc.next, wire.LegacyLauncher, wire.Capability, wire.Speed, wire.Preset, err)
			}
			d := pick.Dispatch()
			if pick.Reason != TierReasonUnavailable || pick.Checks[0].Available || pick.Checks[1].Available || !pick.Checks[2].Available || !pick.Checks[0].ModelRejected || d.Args["effort_routing_note"] != nil {
				t.Fatalf("bad routing history: %+v", pick)
			}
			var receipt strings.Builder
			d.WriteReceiptNotes(&receipt, "Task")
			if pick.Checks[0].Reason == "" || !strings.Contains(receipt.String(), pick.Checks[0].Reason) {
				t.Fatalf("missing skipped candidate in %q", receipt.String())
			}
		})
	}
}

func TestTaskTierCapabilityDefaultRole(t *testing.T) {
	c, h := newRoleLaunchComponent(t, proto.Launcher{Name: "limited", Agent: "codex", Source: "zshrc", ReadonlyUnsupported: true})
	role := ModelTier{Readonly: true, CandidatePolicy: CandidatePolicyPace, Candidates: []TierCandidate{
		{Launcher: "limited"}, {Launcher: "codex"},
	}}
	role.Normalize()
	putRoleLaunchProfile(t, h, map[string]ModelTier{"dev": role})
	req := LaunchResolveReq{
		EntryPoint: "task_plan", TaskDispatch: true, FailClosedReadonly: true, DraftFn: launchadapt.DraftFromTaskPlan,
		Draft: assistantwire.LaunchDraftInput{Machine: "box"},
	}
	wire, pick, err := c.ResolveLaunch(t.Context(), req)
	if err != nil || pick == nil || pick.Candidate != 1 || pick.Policy != CandidatePolicyPace || wire.Preset != "dev" || wire.Capability != "readonly" || wire.LegacyLauncher != "codex" {
		t.Fatalf("default read-only role lost its policy: %+v, %+v, %v", wire, pick, err)
	}
	req.Draft.Capability = "full"
	if wire, _, err = c.ResolveLaunch(t.Context(), req); err == nil || wire.LegacyLauncher != "" {
		t.Fatalf("a write intent bypassed the read-only role: %+v, %v", wire, err)
	}
}

func TestTaskTierCapabilityPlan(t *testing.T) {
	c, req := taskTierCapabilityFixture(t, TierCandidate{Launcher: "pi"}, TierCandidate{Launcher: "claude"})
	req.Draft.Capability = "plan"
	wire, pick, err := c.ResolveLaunch(t.Context(), req)
	if err != nil || pick == nil || pick.Candidate != 1 || !pick.Checks[0].ModelRejected || wire.LegacyLauncher != "claude" || wire.Capability != "workspace" || wire.LegacyMode != "plan" {
		t.Fatalf("expected the next candidate with plan mode, got %+v, %+v, %v", wire, pick, err)
	}
}

func TestTaskTierCapabilityAllRefused(t *testing.T) {
	c, req := taskTierCapabilityFixture(t, TierCandidate{Launcher: "claude"}, TierCandidate{Launcher: "pi"})
	req.Draft.Speed = "ultrafast"
	wire, _, err := c.ResolveLaunch(t.Context(), req)
	var refused *assistantwire.LaunchRefusalError
	if !errors.As(err, &refused) || refused.Code != assistantwire.LaunchFailSpeedUnsupported || !strings.Contains(err.Error(), "claude") || !strings.Contains(err.Error(), "pi") || wire.LegacyLauncher != "" {
		t.Fatalf("lost an incompatible candidate or left the role: %q, %v", wire.LegacyLauncher, err)
	}
}

func TestTaskTierCapabilityPreservesSelection(t *testing.T) {
	c, base := taskTierCapabilityFixture(t, TierCandidate{Launcher: "claude"}, TierCandidate{Launcher: "codex"})
	base.Draft.Speed = "ultrafast"
	for _, tc := range []struct {
		name   string
		change func(*LaunchResolveReq)
	}{
		{"explicit launcher", func(r *LaunchResolveReq) { r.Draft.Launcher = "claude" }},
		{"explicit model", func(r *LaunchResolveReq) { r.Draft.Model = "example-model" }},
		{"explicit runtime", func(r *LaunchResolveReq) { r.Draft.Runtime = "claude" }},
		{"kept session", func(r *LaunchResolveReq) { r.Keep = &TierKeep{Prev: TaskDispatch{Tier: "dev", Launcher: "claude"}} }},
		{"manual", func(r *LaunchResolveReq) { r.TaskDispatch = false }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := base
			tc.change(&req)
			wire, _, err := c.ResolveLaunch(t.Context(), req)
			var refused *assistantwire.LaunchRefusalError
			if !errors.As(err, &refused) || refused.Code != assistantwire.LaunchFailSpeedUnsupported {
				t.Fatalf("selection not preserved: %q, %v", wire.LegacyLauncher, err)
			}
		})
	}
}

func TestTaskTierCapabilityRespectsAccount(t *testing.T) {
	for _, quota := range []bool{false, true} {
		c, req := taskTierCapabilityFixture(t, TierCandidate{Launcher: "claude"}, TierCandidate{Launcher: "codex"})
		req.Draft.Speed = "ultrafast"
		if quota {
			reset := time.Now().Add(time.Hour)
			c.RecordHealth(t.Context(), "box", "codex", HealthResult{Source: HealthSourceCheck, Kind: ErrKindUsageLimit, Err: "usage limit reached", ResetsAt: &reset})
		} else {
			c.RecordStartFailure(t.Context(), "box", "codex", &rpc.Error{Code: proto.CodeLauncherMissing, Message: "command not found: codex"})
		}
		wire, pick, err := c.ResolveLaunch(t.Context(), req)
		if quota && (err != nil || pick == nil || !pick.QuotaBlocked) || !quota && err == nil {
			t.Fatalf("wrong result for unavailable account (quota=%v): %q, %+v, %v", quota, wire.LegacyLauncher, pick, err)
		}
	}
}
