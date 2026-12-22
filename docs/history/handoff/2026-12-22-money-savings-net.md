# Savings of the money flow by their net change

Branch: claude/project-thread-ig4n4z
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

A look at the page with the first real two weeks found the flow's savings far above the amount its first line says was
saved. The account that is paid into spends nothing itself, so it counted as a savings account: the pay came out of it
again as "taken back", and each card payment looked like money saved in the card.

- An account that pays cards is an everyday one, and one that is paid by card payments is a card (`useOf` in
  `money/web/src/model/savings.ts`), however few rows the ledger has.
- A savings account counts by its net change: transfers, interest and fees.
- What moves from one of the owner's accounts to another goes straight to the savings and is no longer part of what came
  in. The savings are called 存进账户 then, 存下来 when all of them came from the income.
- An account without last digits and one of its name with them are two accounts.

Checked with an invented fortnight of the same shape in the tests, and by eye with the page's sample data.
