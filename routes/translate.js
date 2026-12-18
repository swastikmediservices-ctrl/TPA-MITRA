'use strict';

const express = require('express');
const router = express.Router();
const { GoogleGenerativeAI } = require('@google/generative-ai');
const db = require('../database/db');
const { requireAuth, requireTenantContext } = require('../middleware/auth');

// In-memory cache to make repeated translations instant
const translationCache = {};

router.post('/', requireAuth, requireTenantContext, async (req, res) => {
  const { text, targetLang } = req.body || {};
  if (!text) return res.json({ translatedText: '' });
  if (!targetLang || targetLang === 'en') return res.json({ translatedText: text });

  const cacheKey = `${targetLang}_${text}`;
  if (translationCache[cacheKey]) {
    return res.json({ translatedText: translationCache[cacheKey] });
  }

  try {
    const setting = db.get(
      "SELECT setting_value FROM system_settings WHERE hospital_id = ? AND setting_key = 'gemini_api_key'",
      req.tenantId
    );
    const apiKey = (setting && setting.setting_value) || process.env.GEMINI_API_KEY || null;

    if (!apiKey) {
      return res.json({ translatedText: text });
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({ model: 'gemini-3.5-flash-lite' });
    const prompt = `Translate the following system notification message to ${targetLang}.
Only output the translated text. Maintain any formatting or emojis. Do not wrap in quotes.
Text: "${text}"`;
    const result = await model.generateContent(prompt);
    const translated = result.response.text().trim();
    translationCache[cacheKey] = translated;
    res.json({ translatedText: translated });
  } catch (err) {
    console.error('Translation error:', err.message);
    res.json({ translatedText: text });
  }
});

module.exports = router;
