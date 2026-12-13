# Suggested Replies

## 1. Main composer

After a main-chat answer completes, the composer can show the highest-ranked likely next user message as ghost text. Tab fills the textarea for editing or sending. Escape dismisses the suggestion. Side chat and routine composers have no suggestion feed.

## 2. Model selection

**Chat → Suggested replies** controls extra model requests and defaults on. The host uses an explicitly selected compaction model through its saved route, including any catalog identity verified for that deployment. With no selection, it uses the provider instance and model that served the answer, including a configured fallback that answered. An unavailable explicit selection or a route without verified native JSON Schema support yields no suggestion.

## 3. Display states

The ghost appears in an empty textarea outside IME composition. The composer hides its default placeholder while the ghost is visible. Typing hides the ghost until the textarea is empty again.

## 4. Model contract

The request contains up to the first 2,000 Unicode code points of the latest user message and the first 4,000 of the answer. The host uses the composer text before file mentions expand. It applies the configured outgoing redaction policy before taking either prefix and retains whitespace in those prefixes.

Native schema mode constrains the response to an object with one required field, `suggestions`, an array of strings. The wire schema is stable for caching. The model ranks zero to three candidates. Local validation rejects the whole response if any candidate is blank, spans multiple lines, exceeds 80 Unicode code points, or fails the command guard in §10.

## 5. Completion and delivery

The desktop turn publishes its terminal frame and releases normal input admission independently of the auxiliary request. A completed assistant answer with no pending tool calls or guidance can start the request. The auxiliary request has a 15-second total budget and can retry its own transport once on the same route within that budget. Its billed token usage and available cost are recorded in the auxiliary model log.

The owning chat stream receives the existing `suggested_replies` frame with the first ranked reply from the validated array. Live answer deltas and saved answer text preserve literal markup. Saved transcripts are read as written because a historical footer can be identical to an intentional example.

## 6. Renderer

### 6.1 Store and overlay

`use-suggested-replies.ts` subscribes to the chat stream and owns the current suggestion and dismiss state. Each chat tile reads its own group’s suggestion. The group stream accepts a suggestion only for its current completed turn. A send or transcript replacement clears that tile’s suggestion and invalidates delayed frames from the previous turn. Composer remounts retain the active suggestion. The ghost overlay is hidden from accessibility APIs and ignores pointer input.

### 6.2 Composer integration

Tab fills an active, visible suggestion in an enabled composer, puts the caret at the end, and consumes the suggestion. Escape dismisses it while allowing the usual window-level Stop handling. The user still submits the filled text explicitly.

## 7. Lifecycle

A pending request belongs to the completed turn. A new turn, Stop, or a session transition aborts it. Saving the setting as disabled aborts the pending request. The generator checks live enablement before the initial attempt and before a retry. A result that arrives after cancellation is ignored. Incomplete, interrupted, and failed answers produce no follow-up request.

## 8. Empty and invalid output

An empty array, invalid output, a refusal, or a route without native schema mode leaves the composer without a suggestion. Repeated transport failure also leaves the composer without a suggestion.

## 9. Enforcing tests

The suggested-reply engine and native provider wire tests cover request caps, stable schema, rejected arrays, and the retry limit. Stream durability tests cover terminal event ordering, stop and navigation cancellation, disabled settings, and verbatim answer text. The renderer hook and Composer tests cover clearing, dismissal, the command guard, and Tab fill.

## 10. Command-payload guard

Both the host and renderer use [the command prefix guard](../../../src/shared/suggested-reply.ts) to reject suggestions starting with `/`, `!`, or an environment assignment after leading whitespace. The environment check is limited to the `$NAME=` shape so currency and prose survive.

## Related

- [Conversation Loop](../architecture.md#conversation-loop)
- [Composer message queue](../../blueprints/composer-redesign-message-queue.md)
- [Product vision](../../vision/README.md)
