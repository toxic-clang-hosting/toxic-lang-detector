// ── 3-layer antisocial language analysis pipeline ───────────────────────────

const { callLLM } = require('./llm-client');
const {
  LAYER1_SYSTEM,
  LAYER2_SYSTEM,
  LAYER3_SYSTEM,
  COMBINED_SYSTEM,
  buildLayer1Prompt,
  buildLayer2Prompt,
  buildLayer3Prompt,
  buildCombinedPrompt,
} = require('./prompts');

const FAST_MODE = process.env.FAST_MODE === 'true';

function writingWords(text) {
  return [...text.matchAll(/[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*/gu)]
    .filter(match => match[0].toLowerCase() !== match[0].toUpperCase());
}

function capitalizeFirstLetter(text) {
  return text.replace(/[\p{Ll}\p{Lu}\p{Lt}]/u, letter => letter.toUpperCase());
}

function detectCaseStyle(original) {
  const words = writingWords(original);
  if (!words.length) return 'uncased';
  if (original === original.toLowerCase()) return 'lowercase';
  if (original === original.toUpperCase()) return 'uppercase';

  const initialCapital = word => word === capitalizeFirstLetter(word.toLowerCase());
  if (words.length > 1 && words.every(match => initialCapital(match[0]))) {
    return 'title';
  }

  const firstLetter = original.match(/[\p{Ll}\p{Lu}\p{Lt}]/u)[0];
  const regularWords = words.every(match =>
    match[0] === match[0].toLowerCase() || initialCapital(match[0]));
  if (firstLetter === firstLetter.toUpperCase() && regularWords) {
    return 'sentence';
  }
  return 'mixed';
}

function matchCaseStyle(original, replacement, style = detectCaseStyle(original)) {
  if (style === 'lowercase') return replacement.toLowerCase();
  if (style === 'uppercase') return replacement.toUpperCase();
  if (style === 'title') {
    return replacement.toLowerCase().replace(
      /[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*/gu,
      word => capitalizeFirstLetter(word)
    );
  }
  if (style !== 'sentence') return replacement;

  // Preserve names capitalized inside the original sentence, such as Rick/Morty.
  const namedWords = new Map();
  for (const match of writingWords(original)) {
    const word = match[0];
    const prefix = original.slice(0, match.index);
    const sentenceStart = /^[^\p{L}]*$/u.test(prefix) || /[.!?]\s*[^\p{L}]*$/u.test(prefix);
    if (!sentenceStart && word !== 'I' && word !== word.toLowerCase()) {
      namedWords.set(word.toLowerCase(), word);
    }
  }

  return replacement.toLowerCase()
    .replace(/[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*/gu,
      word => namedWords.get(word) || word)
    // Capitalize sentence starts, including after a quote or a newline.
    .replace(/(^|[.!?]+\s+|\n+)([^\p{L}\p{N}]*)(\p{L})/gu,
      (_, boundary, punctuation, letter) => boundary + punctuation + letter.toUpperCase())
    // Preserve the English pronoun I and contractions such as I'm / I'll.
    .replace(/(?<![\p{L}\p{M}])i(?![\p{L}\p{M}])/gu, 'I');
}

function normalizeDecision(result) {
  const { layer1, layer2, layer3 } = result;
  if (typeof layer1?.harm_candidate !== 'boolean' || !layer3 || typeof layer3 !== 'object') {
    throw new Error('Incomplete model analysis');
  }
  if (!layer1.harm_candidate) {
    result.layer2 = {
      target_analysis: 'No harmful expression detected.',
      override: 'CLEAR_ALL',
      rule_applied: 'B',
      adjusted_categories: [],
      policy_reason: 'Layer 1 found no harm candidate.',
      adjusted_confidence: 0,
    };
  } else if (!['KEEP', 'DOWNGRADE', 'CLEAR_ALL'].includes(layer2?.override)) {
    throw new Error('Invalid policy override from model');
  }

  const intervene = layer1.harm_candidate && result.layer2.override === 'KEEP';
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
