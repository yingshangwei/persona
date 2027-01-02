package models

// A short-lived policy from the workbench observer applies only at task
// admission. It cannot send a message, retry an agent or change its permissions.
// A missing, stale or mismatched policy leaves the installed profile in charge.
import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type workbenchOption struct {
	Model  string `json:"model"`
	Effort string `json:"effort"`
}
type workbenchRoute struct {
	Base    []workbenchOption `json:"base"`
	Choices []workbenchOption `json:"choices"`
	Hold    int64             `json:"hold,omitempty"`
	Offer   *workbenchOption  `json:"offer,omitempty"`
	Slot    int64             `json:"slot,omitempty"`
	Until   int64             `json:"until,omitempty"`
}
type workbenchSnapshot struct {
	Version   int                                  `json:"version"`
	Generated int64                                `json:"generated"`
	Expires   int64                                `json:"expires"`
	Profile   string                               `json:"profile"`
	Routes    map[string]map[string]workbenchRoute `json:"routes"`
}

// A start can be planned more than once. Claim at most one upgrade per
// interval, across all machines and even across a hub handover. Reservations
// are intentionally conservative when a launch subsequently fails.
type workbenchClaim struct {
	workbenchOption
	Task string `json:"task"`
}

func claimOffer(home string, slot int64, option workbenchOption, task string) bool {
	if task == "" {
		return false
	}
	dir := filepath.Join(home, "workbench-offers")
	if os.MkdirAll(dir, 0700) != nil {
		return false
	}
	file := filepath.Join(dir, strconv.FormatInt(slot, 10))
	claim := workbenchClaim{option, task}
	f, err := os.OpenFile(file, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if os.IsExist(err) {
		var prev workbenchClaim
		b, e := os.ReadFile(file)
		return e == nil && json.Unmarshal(b, &prev) == nil && prev == claim
	}
	if err != nil {
		return false
	}
	err = json.NewEncoder(f).Encode(claim)
	return f.Close() == nil && err == nil
}

func validRouteOption(o workbenchOption) bool {
	return len(o.Model) > 0 && len(o.Model) <= 200 && !strings.ContainsAny(o.Model, " \t\r\n\\") &&
		!strings.HasPrefix(o.Model, "-") && !strings.Contains(o.Model, "..") &&
		(o.Effort == "max" || o.Effort == "high" || o.Effort == "medium" || o.Effort == "low")
}

func continuityRoute(home, profile, name string, active bool, facts TierFacts, base []TierCandidate, now time.Time) ([]TierCandidate, time.Time, string) {
	pass := func() ([]TierCandidate, time.Time, string) { return base, time.Time{}, "" }
	if home == "" || !active || !facts.TaskDispatch || facts.ScheduledChat || facts.Profile != nil || facts.Machine == "" ||
		facts.Keep != nil || facts.Model != "" || facts.Launcher != "" || facts.runtimeOverride != "" || facts.channelOverride != "" ||
		len(facts.launchRejected) != 0 || len(base) == 0 || name == SuperviseRole {
		return pass()
	}
	path := filepath.Join(home, "workbench-routing.json")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 65536 || info.Mode().Perm()&0022 != 0 {
		return pass()
	}
	f, err := os.Open(path)
	if err != nil {
		return pass()
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, 65537))
	var snapshot workbenchSnapshot
	if err != nil || len(b) > 65536 || json.Unmarshal(b, &snapshot) != nil {
		return pass()
	}
	stamp := now.Unix()
	if snapshot.Version != 1 || snapshot.Profile != profile || profile == "" || snapshot.Generated > stamp+5 ||
		snapshot.Expires <= stamp || snapshot.Expires <= snapshot.Generated || snapshot.Expires-snapshot.Generated > 180 {
		return pass()
	}
	rule, ok := snapshot.Routes[facts.Machine][name]
	if !ok || len(rule.Base) != len(base) || len(rule.Choices) > 10 {
		return pass()
	}
	for i, v := range base {
		if v.Launcher != "codex" || rule.Base[i].Model != v.Model || rule.Base[i].Effort != v.Effort ||
			v.Launcher != base[0].Launcher || v.PermissionMode != base[0].PermissionMode || v.Speed != base[0].Speed ||
			v.Runtime != base[0].Runtime || v.Channel != base[0].Channel {
			return pass()
		}
	}
	if len(rule.Choices) == 0 {
		if rule.Hold > stamp && rule.Hold <= stamp+3600 {
			return base, time.Unix(rule.Hold, 0), "wait"
		}
		return pass()
	}
	makeCandidate := func(option workbenchOption) TierCandidate {
		c := base[0]
		c.Model = option.Model
		c.Effort = option.Effort
		return c
	}
	result := make([]TierCandidate, 0, len(rule.Choices)+1)
	seen := make(map[string]bool)
	for _, opt := range rule.Choices {
		if !validRouteOption(opt) || seen[opt.Model] {
			return pass()
		}
		seen[opt.Model] = true
		result = append(result, makeCandidate(opt))
	}
	if opt := rule.Offer; opt != nil && name == "wb_mid" && validRouteOption(*opt) && (opt.Effort == "high" || opt.Effort == "max") &&
		rule.Slot > 0 && rule.Slot <= stamp && rule.Until > stamp && rule.Until <= rule.Slot+3600 && claimOffer(home, rule.Slot, *opt, facts.DispatchTaskID) {
		picked := []TierCandidate{makeCandidate(*opt)}
		for _, opt2 := range result {
			if opt2.Model != opt.Model {
				picked = append(picked, opt2)
			}
		}
		return picked, time.Time{}, "surplus"
	}
	if len(result) == len(base) {
		same := true
		for i, c := range result {
			if c.Model != base[i].Model || c.Effort != base[i].Effort {
				same = false
			}
		}
		if same {
			return pass()
		}
	}
	return result, time.Time{}, "availability"
}
