# Operations automation live checks

Branch: none
Status: follow-up
Updated: 2026-12-03

## Remaining

- Not yet observed live: a signed Home call through the VPS operations channel (the first operation that runs through
  it is the check), and the service token (unused while the round runs in Duet).
- Not done with the stack: the live connector, service-token and Duet read tests, fix runs (`not_yet_available`) and
  Mail Hero's second copy (held until a rolling retention). With the policy approved, Home asks for `backup_verify`
  (`backup_verify_due`) and the private T1 rules run it once Agent mode allows T1.
