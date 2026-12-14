package sync

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func contractDir(t *testing.T) string {
	t.Helper()
	candidates := []string{
		"contracts/backup-retention-v1",
		"../../../contracts/backup-retention-v1",
	}
	if srcdir := os.Getenv("TEST_SRCDIR"); srcdir != "" {
		if ws := os.Getenv("TEST_WORKSPACE"); ws != "" {
			candidates = append([]string{filepath.Join(srcdir, ws, "contracts/backup-retention-v1")}, candidates...)
		}
	}
	for _, dir := range candidates {
		if _, err := os.Stat(filepath.Join(dir, "cases.json")); err == nil {
			return dir
		}
	}
	t.Fatalf("contracts/backup-retention-v1/cases.json not found; build //contracts/backup-retention-v1:cases")
	return ""
}

func contractBaseKey(day, seq int) string {
	stamp := time.Date(2026, 1, 1, 5+seq, 23, 0, 0, time.UTC).AddDate(0, 0, day)
	return fmt.Sprintf("manifests/%s-base.json", stamp.Format("2006-01-02T150405Z"))
}

type retentionCase struct {
	ID              int              `json:"id"`
	Copies          [][]int          `json:"copies"`
	MayDeletePinned map[string][]int `json:"may_delete_pinned"`
}

type retentionCasesFile struct {
	Contract string          `json:"contract"`
	Keeps    []string        `json:"keeps"`
	Cases    []retentionCase `json:"cases"`
}

type implementationsFile struct {
	Cleanups []struct {
		ID         string `json:"id"`
		Keep       int    `json:"keep"`
		PinsProven bool   `json:"pins_proven"`
	} `json:"cleanups"`
}

func loadRetentionContract(t *testing.T) (retentionCasesFile, int) {
	t.Helper()
	dir := contractDir(t)
	rawCases, err := os.ReadFile(filepath.Join(dir, "cases.json"))
	if err != nil {
		t.Fatalf("read cases.json: %v", err)
	}
	rawReg, err := os.ReadFile(filepath.Join(dir, "implementations.json"))
	if err != nil {
		t.Fatalf("read implementations.json: %v", err)
	}
	var cases retentionCasesFile
	if err := json.Unmarshal(rawCases, &cases); err != nil {
		t.Fatalf("unmarshal cases: %v", err)
	}
	var reg implementationsFile
	if err := json.Unmarshal(rawReg, &reg); err != nil {
		t.Fatalf("unmarshal implementations.json: %v", err)
	}
	if cases.Contract != "backup-retention-v1" || !slices.Contains(cases.Keeps, strconv.Itoa(KeepBases)) {
		t.Fatalf("unexpected contract metadata: %q %v", cases.Contract, cases.Keeps)
	}
	for _, entry := range reg.Cleanups {
		if entry.ID == "kv-store-dropbox" {
			if entry.Keep != KeepBases || !entry.PinsProven {
				t.Fatalf("unexpected registry entry: %+v", entry)
			}
			return cases, entry.Keep
		}
	}
	t.Fatalf("kv-store-dropbox not found in implementations.json")
	return cases, 0
}

func checkRetentionCase(t *testing.T, tc retentionCase, keep int, sharedObj string) []string {
	t.Helper()
	keyToID := make(map[string]int, len(tc.Copies))
	idToUniqueObj := make(map[int]string, len(tc.Copies))
	var completeBases, incompleteBases []string
	referenced := make(map[string][]string)
	allObjects := []string{sharedObj}
	provenKey := ""

	for _, row := range tc.Copies {
		copyID, day, seq, done, proven := row[0], row[1], row[2], row[3] != 0, row[4] != 0
		key := contractBaseKey(day, seq)
		keyToID[key] = copyID
		uniqueObj := fmt.Sprintf("objects/%064x", copyID)
		idToUniqueObj[copyID] = uniqueObj
		allObjects = append(allObjects, uniqueObj)
		if done {
			completeBases = append(completeBases, key)
			referenced[key] = []string{sharedObj, uniqueObj}
			if proven {
				provenKey = key
			}
		} else {
			incompleteBases = append(incompleteBases, key)
		}
	}

	plan := PlanKvRetention(RetentionInput{
		CompleteBases:        completeBases,
		IncompleteBases:      incompleteBases,
		AllObjectKeys:        allObjects,
		ReferencedByManifest: referenced,
		Keep:                 keep,
		Pinned:               provenKey,
	})
	return verifyRetentionPlan(t, retentionCheckCtx{
		tc:            tc,
		keep:          keep,
		sharedObj:     sharedObj,
		keyToID:       keyToID,
		idToUniqueObj: idToUniqueObj,
		plan:          plan,
	})
}

type retentionCheckCtx struct {
	tc            retentionCase
	keep          int
	sharedObj     string
	keyToID       map[string]int
	idToUniqueObj map[int]string
	plan          RetentionPlan
}

func verifyRetentionPlan(t *testing.T, ctx retentionCheckCtx) []string {
	t.Helper()
	deletedKeys := make(map[string]bool)
	for _, k := range append(ctx.plan.DeleteBases, ctx.plan.DeleteIncomplete...) {
		deletedKeys[k] = true
	}
	allowed := make(map[int]bool)
	for _, id := range ctx.tc.MayDeletePinned[strconv.Itoa(ctx.keep)] {
		allowed[id] = true
	}
	var wrong []string
	for k := range deletedKeys {
		if id := ctx.keyToID[k]; !allowed[id] {
			wrong = append(wrong, fmt.Sprintf("case %d: deleted %d", ctx.tc.ID, id))
		}
	}
	deletedObjs := make(map[string]bool, len(ctx.plan.DeleteObjects))
	for _, o := range ctx.plan.DeleteObjects {
		deletedObjs[o] = true
	}
	for _, row := range ctx.tc.Copies {
		copyID, day, seq, done := row[0], row[1], row[2], row[3] != 0
		key := contractBaseKey(day, seq)
		if done && !deletedKeys[key] && (deletedObjs[ctx.sharedObj] || deletedObjs[ctx.idToUniqueObj[copyID]]) {
			t.Fatalf("case %d deleted referenced object for kept copy %d", ctx.tc.ID, copyID)
		}
	}
	return wrong
}

func TestDeletesOnlyWhatBackupRetentionV1Allows(t *testing.T) {
	cases, keep := loadRetentionContract(t)
	sharedObj := "objects/" + strings.Repeat("a", 64)
	var wrong []string
	for _, tc := range cases.Cases {
		wrong = append(wrong, checkRetentionCase(t, tc, keep, sharedObj)...)
	}
	if len(wrong) > 0 {
		t.Fatalf("retention contract violations: %v", wrong)
	}
	if len(cases.Cases) <= 400 {
		t.Fatalf("expected >400 contract cases, got %d", len(cases.Cases))
	}
}
