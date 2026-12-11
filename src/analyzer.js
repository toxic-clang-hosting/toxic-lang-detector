  layer3.verdict = intervene ? 'HARMFUL' : 'SAFE';
  layer3.action = intervene ? 'RECOMMEND' : 'NO_ACTION';
  if (!intervene) {
    layer3.recommended_report_categories = [];
    layer3.replacement_suggestion = null;
    delete layer3.suggestion_fallback;
    delete layer3.replacement_suggestion_raw;
    delete layer3.suggestion_case_adjusted;
    delete layer3.suggestion_case_style;
  } else {
    if (!Array.isArray(layer3.recommended_report_categories)) {
      throw new Error('Missing report categories from model');
    }

    const original = String(result.message ?? '');
    const rawSuggestion = layer3.replacement_suggestion;
    const missingSuggestion = typeof rawSuggestion !== 'string' || !rawSuggestion.trim();
    const replacement = missingSuggestion ? "let's keep playing" : rawSuggestion;

    if (missingSuggestion) {
      layer3.suggestion_fallback = true;
    } else {
      delete layer3.suggestion_fallback;
    }

    // Keep the unmodified model response available in the API result.
    layer3.replacement_suggestion_raw = typeof rawSuggestion === 'string' ? rawSuggestion : null;
    const caseStyle = detectCaseStyle(original);
    layer3.replacement_suggestion = matchCaseStyle(original, replacement, caseStyle);
    layer3.suggestion_case_style = caseStyle;
    layer3.suggestion_case_adjusted = layer3.replacement_suggestion !== replacement;
  }
  return result;
}

/**
 * Analyze a single message — fast mode (1 API call) or standard (3 API calls).
 */
async function analyzeOne(message, context, settings) {
  if (FAST_MODE) {
    const result = await callLLM({
      ...settings,
      system: COMBINED_SYSTEM,
      user: buildCombinedPrompt(message, context),
    });
    return normalizeDecision({ message, layer1: result.layer1, layer2: result.layer2, layer3: result.layer3 });
  }

  // Standard 3-call pipeline
  const layer1 = await callLLM({
    ...settings,
    system: LAYER1_SYSTEM,
    user: buildLayer1Prompt(message, context),
  });

  let layer2;
  if (layer1.harm_candidate) {
    layer2 = await callLLM({
      ...settings,
      system: LAYER2_SYSTEM,
      user: buildLayer2Prompt(message, layer1, context),
    });
  } else {
    layer2 = {
      override: 'CLEAR_ALL',
      adjusted_categories: [],
      policy_reason: 'No harm detected in Layer 1; skipping edge-case filter.',
      adjusted_confidence: 0,
    };
  }

  const layer3 = await callLLM({
    ...settings,
    system: LAYER3_SYSTEM,
    user: buildLayer3Prompt(message, layer1, layer2, context),
  });

  return normalizeDecision({ message, layer1, layer2, layer3 });
}

/**
 * Analyze an array of messages, with optional rate-limit delay between calls.
 * @param {Array<{message: string, context?: string}>} messages
 * @param {object} settings - { provider, model, apiKey, delayMs? }
 * @returns {Promise<Array>}
 */
async function analyzeMessages(messages, settings) {
  const results = [];
  const delay = settings.delayMs ?? 300;

  for (const item of messages) {
    try {
      const result = await analyzeOne(item.message, item.context ?? null, settings);
      results.push({ ...result, error: null });
    } catch (err) {
      results.push({
        message: item.message,
        layer1: null,
        layer2: null,
        layer3: null,
        error: err.message,
      });
    }
    if (delay > 0) await sleep(delay);
  }

  return results;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { analyzeOne, analyzeMessages, normalizeDecision };
