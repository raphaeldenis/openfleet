import { log } from '../../logger.js';

export interface GeminiHookReporterInput {
  hookUrl: string;
  /** The id of the daemon session the hooks belong to. */
  sessionId: string;
}

export interface GeminiHookReporter {
  sessionStart(source: 'startup' | 'resume'): Promise<void>;
  userPromptSubmit(prompt: string): Promise<void>;
  stop(lastAssistantMessage: string): Promise<void>;
  notification(message: string): Promise<void>;
  sessionEnd(reason: string): Promise<void>;
}

/**
 * Posts the hooks Claude Code would send, derived from the lifecycle of the Gemini turns, to the hook server of the daemon.
 * A post that fails is logged (never with the url, which holds the hook token) and never throws: the turn is then over locally.
 */
export function createGeminiHookReporter({ hookUrl, sessionId }: GeminiHookReporterInput): GeminiHookReporter {
  const post = async (event: Record<string, unknown>): Promise<void> => {
    const eventName = String(event['hook_event_name']);
    try {
      const response = await fetch(hookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, ...event }),
      });
      if (!response.ok) log('warn', `gemini hook ${eventName} refused with status ${response.status}`, undefined, { code: 'gemini_hook_not_delivered', sessionId });
    } catch (error) {
      log('warn', `gemini hook ${eventName} not delivered`, error, { code: 'gemini_hook_not_delivered', sessionId });
    }
  };

  return {
    sessionStart: (source) => post({ hook_event_name: 'SessionStart', source }),
    userPromptSubmit: (prompt) => post({ hook_event_name: 'UserPromptSubmit', prompt }),
    stop: (lastAssistantMessage) => post({ hook_event_name: 'Stop', last_assistant_message: lastAssistantMessage }),
    notification: (message) => post({ hook_event_name: 'Notification', notification_type: 'gemini_turn_failed', message }),
    sessionEnd: (reason) => post({ hook_event_name: 'SessionEnd', reason }),
  };
}
