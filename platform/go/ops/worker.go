package ops

import (
	"context"
	"time"

	tracing "github.com/ziyixi/todofy/packages/go-tracing"
)

const (
	poll = 2 * time.Second
	// maxClose is how long a stopping daemon waits for the operation under way. Its receipt says "interrupted" when the
	// application needs longer.
	maxClose = 30 * time.Second
)

func (c *Commands) work() {
	defer close(c.stopped)
	for {
		select {
		case <-c.stop:
			return
		default:
		}
		if worked, err := c.step(); err == nil && worked {
			continue
		}
		// A ledger that could not be read or written is tried again with the next look.
		select {
		case <-c.stop:
		case <-c.wake:
		case <-time.After(poll):
		}
	}
}

// step runs the oldest queued operation. A receipt that could not be written is written before another operation is
// claimed, and the application is not called again for it.
func (c *Commands) step() (worked bool, err error) {
	if c.unwritten == nil {
		claimed, err := c.ledger.claim()
		if err != nil || claimed == nil {
			return false, err
		}
		c.unwritten = &finished{id: claimed.id, ended: c.call(claimed)}
	}
	if err := c.ledger.finish(c.unwritten.id, c.unwritten.ended); err != nil {
		return false, err
	}
	c.unwritten = nil
	return true, nil
}

func (c *Commands) call(claimed *receipt) outcome {
	var counters map[string]int32
	// The operation's ID is its run's at Home, whose trace it belongs to.
	err := tracing.Step(context.Background(), "operation.run", []string{claimed.id}, func(ctx context.Context) (err error) {
		counters, err = c.newsletter.Run(ctx, routes[claimed.op])
		return err
	})
	switch {
	case err != nil:
		return outcome{state: "failed", code: err.Error()}
	case counters["unavailable"] > 0:
		return outcome{state: "failed", code: "notion_unavailable", counters: counters}
	default:
		return outcome{state: "succeeded", counters: counters}
	}
}

// Close starts no further operation and waits for the one under way.
func (c *Commands) Close() {
	if c.stop == nil {
		return
	}
	close(c.stop)
	select {
	case <-c.stopped:
		_ = c.ledger.db.Close()
	case <-time.After(maxClose):
	}
}
