export interface CorrectionLike {
  id: string;
  orderIndex: number;
  originalSnippet: string;
  suggestedSnippet: string;
  status: string;
  isUncertain: boolean;
}

/**
 * Reconstructs the final script deterministically from the immutable originalText
 * and the list of corrections whose status is 'accepted'.
 * Unaccepted/rejected/uncertain-unaccepted corrections leave the original text untouched.
 */
export function applyAcceptedCorrections(
  originalText: string,
  correctionsList: CorrectionLike[]
): string {
  const accepted = correctionsList
    .filter((c) => c.status === 'accepted' && c.originalSnippet && c.suggestedSnippet !== c.originalSnippet)
    .sort((a, b) => a.orderIndex - b.orderIndex);

  if (accepted.length === 0) {
    return originalText;
  }

  let result = originalText;
  let searchCursor = 0;

  for (const item of accepted) {
    const idx = result.indexOf(item.originalSnippet, searchCursor);
    if (idx !== -1) {
      result =
        result.slice(0, idx) +
        item.suggestedSnippet +
        result.slice(idx + item.originalSnippet.length);
      searchCursor = idx + item.suggestedSnippet.length;
    } else {
      // Fallback search from start if earlier edit shifted context
      const fallbackIdx = result.indexOf(item.originalSnippet);
      if (fallbackIdx !== -1) {
        result =
          result.slice(0, fallbackIdx) +
          item.suggestedSnippet +
          result.slice(fallbackIdx + item.originalSnippet.length);
      }
    }
  }

  return result;
}
