import { SessionRepository } from "../../memory/session-repository.js";

/**
 * Stores conversations without their search row, for tests that never search. This class writes the row with every save on
 * a store that boot does not check, and rewriting it costs as much as the conversation is long; the app writes it once,
 * after the turn.
 */
export class UnsearchedSessionRepository extends SessionRepository {
  protected override indexSessionForSearch(): void {}
}
