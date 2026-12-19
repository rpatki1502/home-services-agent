/**
 * Life-safety messages are fixed text decided in code, sent before any model runs.
 * A model may phrase things well, but "leave the building" must never depend on it.
 */
const GAS_OR_CO =
  /\b(smell(s|ing|ed)? (of )?gas|gas (smell|leak|odou?r)|leaking gas|carbon monoxide|co (alarm|detector))\b/i;

export interface SafetyAlert {
  reason: string;
  message: string;
}

export function safetyCheck(text: string, businessName: string, callbackMinutes: number): SafetyAlert | null {
  if (!GAS_OR_CO.test(text)) return null;
  return {
    reason: "Possible gas leak or carbon monoxide",
    message:
      "Please leave the building now with everyone inside. Don't switch lights or appliances on or off, " +
      "and don't use anything with a flame. Once you're outside, call 911 or your gas company. " +
      `I've alerted ${businessName}'s on-call technician, who will call you within ${callbackMinutes} minutes.`,
  };
}
