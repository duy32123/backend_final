'use strict';

const express = require('express');
const cors = require('cors');
const path = require('path');

const { createConversationState } = require('./state/conversationState');
const { processTurn } = require('./turn');
const { adviseForState } = require('./adviseForState');
const { buildNluPrompt } = require('./nlu/promptBuilder');
const { callLLM } = require('./llm/llmClient');
const { computeMissingSlots } = require('./state/missingSlots');

// ── In-memory session store ─────────────────────────────────────────────
const sessions = new Map();

function getOrCreateSession(sessionId) {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, createConversationState(sessionId));
  }
  return sessions.get(sessionId);
}

// ── Express app ─────────────────────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json());

// Serve frontend static files
const frontendDir = path.join(__dirname, '..', '..', 'frontend');
app.use(express.static(frontendDir));

/**
 * POST /api/conversation/message
 *
 * Request:  { session_id: string, message: string }
 * Response: depends on pipeline stage — see technical-spec.md mục 4
 *
 * Flow:
 *  1. Lấy/tạo session state
 *  2. Gọi LLM NLU để trích slot thô từ tin nhắn
 *  3. processTurn() — canonical + merge + missing slots
 *  4. Nếu còn thiếu slot → trả clarifying question
 *  5. Nếu đủ slot → adviseForState() (M2→M3→M4 kèm guardrail)
 */
app.post('/api/conversation/message', async (req, res) => {
  try {
    const { session_id, message } = req.body;

    if (!session_id || !message) {
      return res.status(400).json({
        error: 'Thiếu session_id hoặc message.',
      });
    }

    let state = getOrCreateSession(session_id);

    // ── Bước 1: Gọi LLM NLU để trích xuất slot thô ───────────────────
    const missingSlots = computeMissingSlots(state);
    const { system, user } = buildNluPrompt(state, missingSlots, message);

    let rawExtraction = {};
    try {
      const llmResponse = await callLLM({ system, user, maxTokens: 500 });
      const stripped = llmResponse.text
        .trim()
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();
      rawExtraction = JSON.parse(stripped);
    } catch (nluErr) {
      // Nếu LLM NLU thất bại, thử parse đơn giản từ message
      console.warn('[NLU] LLM call failed, attempting basic parse:', nluErr.message);
      rawExtraction = basicParse(message, state);
    }

    // ── Bước 2: processTurn — canonical + merge + missing ─────────────
    const turn = processTurn(state, rawExtraction);
    state = turn.state;
    sessions.set(session_id, state);

    // ── Bước 3: Nếu còn thiếu slot → hỏi thêm ───────────────────────
    if (turn.status === 'need_clarification') {
      return res.json({
        session_id,
        status: 'need_clarification',
        reply: turn.clarifyingQuestion ? turn.clarifyingQuestion.question : 'Vui lòng cung cấp thêm thông tin.',
        clarifying_question: turn.clarifyingQuestion,
        state: sanitizeState(state),
      });
    }

    // ── Bước 4: Đủ slot → chạy pipeline M2→M3→M4 ────────────────────
    const result = await adviseForState(state);

    sessions.set(session_id, state);

    // Tạo response tuỳ theo status
    const response = buildApiResponse(session_id, state, result);
    return res.json(response);
  } catch (err) {
    console.error('[API] Error:', err);
    return res.status(500).json({
      error: 'Lỗi server nội bộ.',
      detail: err.message,
    });
  }
});

/**
 * GET /api/conversation/:session_id/state
 * Trả về conversation state hiện tại — hỗ trợ debug và frontend khôi phục phiên.
 */
app.get('/api/conversation/:session_id/state', (req, res) => {
  const { session_id } = req.params;
  if (!sessions.has(session_id)) {
    return res.status(404).json({ error: 'Session không tồn tại.' });
  }
  return res.json({ session_id, state: sanitizeState(sessions.get(session_id)) });
});

/**
 * POST /api/conversation/:session_id/reset
 * Reset session — tiện cho demo.
 */
app.post('/api/conversation/:session_id/reset', (req, res) => {
  const { session_id } = req.params;
  sessions.set(session_id, createConversationState(session_id));
  return res.json({ session_id, status: 'reset', state: sanitizeState(sessions.get(session_id)) });
});

// Fallback — serve frontend index.html cho mọi route không khớp API
app.get('*', (req, res) => {
  res.sendFile(path.join(frontendDir, 'index.html'));
});

// ── Helper functions ────────────────────────────────────────────────────

/**
 * basicParse — fallback NLU khi LLM không khả dụng. Parse đơn giản
 * bằng regex cho các field hay gặp nhất. KHÔNG thay thế LLM NLU —
 * chỉ dùng khi LLM gọi thất bại để demo không bị chết hoàn toàn.
 */
function basicParse(message, state) {
  const result = {};
  const lower = message.toLowerCase();

  // Category detection
  if (/máy lạnh|điều hòa|may lanh|dieu hoa/i.test(lower)) {
    result.category = 'máy lạnh';
  } else if (/tủ lạnh|tu lanh/i.test(lower)) {
    result.category = 'tủ lạnh';
  }

  // Budget
  const budgetMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*(triệu|trieu|tr)\b/);
  if (budgetMatch) {
    result.budget = budgetMatch[0];
  }

  // Room area
  const areaMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*(m2|m²)/);
  if (areaMatch) {
    result.area = areaMatch[0];
  }

  // Installation location
  if (/phòng ngủ|phong ngu/.test(lower)) {
    result.location = 'phòng ngủ';
  } else if (/phòng khách|phong khach/.test(lower)) {
    result.location = 'phòng khách';
  } else if (/phòng bếp|phong bep/.test(lower)) {
    result.location = 'phòng bếp';
  }

  // Household size
  const householdMatch = lower.match(/(\d+)\s*người/);
  if (householdMatch) {
    result['số người'] = householdMatch[0];
  }

  // Sun exposure
  if (/không.*nắng|ít.*nắng|không bị nắng/.test(lower)) {
    result.sun_exposure = false;
  } else if (/nắng|bị nắng|nhiều nắng/.test(lower)) {
    result.sun_exposure = true;
  }

  // Noise priority
  if (/yên tĩnh|êm|ít ồn/.test(lower)) {
    result.noise_priority = true;
  }

  return result;
}

function sanitizeState(state) {
  return {
    session_id: state.session_id,
    category: state.category,
    slots: state.slots,
    missing_slots: computeMissingSlots(state),
    asked_slots: state.asked_slots,
    rejected_fields: state.rejected_fields,
    turn_count: state.turn_count,
  };
}

function buildApiResponse(sessionId, state, result) {
  const base = {
    session_id: sessionId,
    state: sanitizeState(state),
  };

  if (result.status === 'not_ready') {
    return {
      ...base,
      status: 'not_ready',
      reply: 'Chưa đủ thông tin để tư vấn. Vui lòng cung cấp thêm.',
      missing_slots: result.missing_slots || [],
    };
  }

  if (result.status === 'no_results') {
    return {
      ...base,
      status: 'no_results',
      reply: result.message || 'Rất tiếc, không tìm thấy sản phẩm phù hợp với yêu cầu của bạn trong catalog hiện tại.',
    };
  }

  if (result.status === 'llm_error') {
    return {
      ...base,
      status: 'llm_error',
      reply: 'Đã xảy ra lỗi khi gọi AI diễn giải. Dưới đây là kết quả xếp hạng thuần túy từ dữ liệu thật.',
      error: result.error,
      ranking: formatRanking(result.ranking),
    };
  }

  if (result.status === 'llm_parse_error') {
    return {
      ...base,
      status: 'llm_parse_error',
      reply: 'AI trả kết quả không đúng định dạng. Dưới đây là kết quả xếp hạng thuần từ dữ liệu thật.',
      ranking: formatRanking(result.ranking),
    };
  }

  // status: ok | corrected | blocked
  return {
    ...base,
    status: result.status,
    reply: buildReplyText(result),
    summary: result.summary || null,
    items: (result.items || []).map(formatItem),
    corrections: result.corrections || [],
    rejected_items: result.rejected_items || [],
    validation_status: result.status,
    ranking_meta: result.ranking
      ? {
          total_scored: result.ranking.results ? result.ranking.results.length : 0,
          relaxed_steps: result.ranking.relaxed_steps || [],
        }
      : null,
  };
}

function buildReplyText(result) {
  if (result.status === 'blocked') {
    return result.message || 'Không có nội dung giải thích hợp lệ sau kiểm tra guardrail. Xin vui lòng thử lại.';
  }
  let reply = result.summary || 'Dưới đây là các sản phẩm phù hợp nhất với nhu cầu của bạn:';
  if (result.status === 'corrected' && result.corrections && result.corrections.length > 0) {
    reply += ` (⚠️ ${result.corrections.length} thông tin đã được sửa bởi hệ thống kiểm tra để đảm bảo chính xác)`;
  }
  return reply;
}

function formatItem(item) {
  return {
    product_id: item.product_id,
    model_code: item.model_code,
    effective_price: item.effective_price,
    headline: item.headline,
    pros: item.pros || [],
    cons: item.cons || [],
    recommendation_reason: item.recommendation_reason,
    matched_reasons: item.matched_reasons || [],
    tradeoffs: item.tradeoffs || [],
    missing_data: item.missing_data || [],
    data_source: item.data_source || { product_id: item.product_id, model_code: item.model_code },
    llm_explanation_missing: item.llm_explanation_missing || false,
  };
}

function formatRanking(ranking) {
  if (!ranking || !ranking.results) return null;
  return {
    results: ranking.results.map((r) => ({
      rank: r.rank,
      product_id: r.product_id,
      model_code: r.model_code,
      effective_price: r.effective_price,
      total_score: r.total_score,
      matched_reasons: r.matched_reasons,
      tradeoffs: r.tradeoffs,
      data_source: { product_id: r.product_id, model_code: r.model_code },
    })),
  };
}

// ── Start server ────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`
╔══════════════════════════════════════════════════════════════╗
║  AI Product Advisor — Server đang chạy                      ║
║  API:      http://localhost:${PORT}/api/conversation/message   ║
║  Frontend: http://localhost:${PORT}/                           ║
╚══════════════════════════════════════════════════════════════╝
    `);
  });
}

module.exports = { app };
