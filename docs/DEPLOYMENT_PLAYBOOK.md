# Deploying the agent for a new customer

How I would take one service business from first call to a live agent. Each step ends with something checkable.

## 1. Discovery (first call, then a few hours on site or on screen)

Learn how the business actually runs, not how the website says it runs.

- **Work:** which services they offer, how long each takes, price ranges they're comfortable quoting, and which jobs they never take.
- **People:** technicians, their skills and shifts, and who is on call after hours.
- **Rules:** service area, booking lead time, cancellation policy, and what must always go to a person (refunds, damage claims, anything legal).
- **Systems:** where bookings, customers and invoices live today, whether that's field-service software, a calendar or a spreadsheet, and how the agent can read and write them (API, export, or not at all yet).
- **Conversations:** 50–100 real past conversations, used with the owner's consent and with personal details removed. These become the test set.
- **Where work gets missed today:** after-hours calls, slow replies, double bookings. This is what the deployment will be measured against.

**Done when:** `customers/<name>/config.json` is written and the owner has read it back and agreed.

## 2. Integrations

Connect to the customer's systems behind the same tool interface (`find_slots`, `book_job`, `cancel_job` and the rest), so the agent and its tests don't change. Start read-only: availability first, writing bookings only once reads have matched reality for a few days. Every write is logged with its inputs and result.

**Done when:** a booking made through the tools appears correctly in the customer's own system, and a test booking can be removed cleanly.

## 3. Tests from their conversations

Turn the real conversations into test cases: the normal requests, the edge cases they actually get (two jobs in one message, a tenant booking for a landlord), their emergencies, and attacks. Check outcomes (what was booked, cancelled or escalated), not wording. Run each case at least three times.

**Done when:** guardrail and safety cases pass on every run, and the rest pass at the rate agreed with the owner.

## 4. Shadow mode (about a week)

The agent drafts every reply and the office sends, edits or discards it. Each edit is a signal: a wrong fact becomes a config fix, a wrong action becomes a new test case, and a missing capability becomes a tool.

**Done when:** the office sends most drafts unchanged, and there have been no safety or rule misses.

## 5. Go live

Turn it on for after-hours first, where the business loses the most today, then for all hours. Before go-live: spend caps and alerts are set, the fallback path is tested by forcing a failure, and the on-call escalation has been tested end to end with a real phone.

## 6. Run it and feed it back

Watch a short list weekly: bookings made, hand-offs and why, tool calls the rules refused, refusals, cost per conversation, and time to first reply. When a failure comes in, fix the flow behind it and add the conversation to the tests.

Anything built for this customer that the next one will also need (a new integration, a new rule type, a better hand-off) goes back into the shared product, so the next deployment is faster than this one.
