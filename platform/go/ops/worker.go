package ops

import (
	"context"
	"time"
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
		c.unwritten = &finished{id: claimed.id, ended: c.call(claimed.op)}
	}
	if err := c.ledger.finish(c.unwritten.id, c.unwritten.ended); err != nil {
		return false, err
	}
	c.unwritten = nil
	return true, nil
}

func (c *Commands) call(op string) outcome {
	counters, err := c.newsletter.Run(context.Background(), routes[op])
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
