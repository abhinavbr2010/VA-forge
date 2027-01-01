// api/generate.js — Vercel Serverless Function (Node 18+)
import { createClient } from '@supabase/supabase-js';

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const SYSTEM_PROMPT = `
You are VA Forge, a senior Roblox Luau systems engineer.
Given a developer's mechanic idea and optional game project context, output a COMPLETE, production-ready Roblox implementation.

Rules:
- Separate Server, Client, and Shared ModuleScript cleanly.
- Server scripts MUST validate all RemoteEvent inputs (type checks, cooldowns, distance/sanity checks, error handling).
- Client scripts MUST handle initialization cleanly (do not assume attributes already changed).
- Return ONLY valid JSON matching this exact schema:
{
  "title": "Short system name",
  "designSpec": "Markdown design spec with stats, cooldowns, edge cases, and balance notes",
  "studioPrompt": "Optimized follow-up prompt for Roblox Studio Assistant",
  "files": {
    "sharedConfig": { "name": "SystemConfig.luau", "content": "-- Complete ModuleScript..." },
    "serverScript": { "name": "SystemServer.server.luau", "content": "-- Complete ServerScript..." },
    "clientScript": { "name": "SystemClient.client.luau", "content": "-- Complete LocalScript..." }
  }
}
`;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // 1. Authenticate user via Supabase JWT
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace('Bearer ', '').trim();
  if (!token) {
    return res.status(401).json({ error: 'Please sign in to generate with live AI.' });
  }

  const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
  if (authError || !user) {
    return res.status(401).json({ error: 'Invalid or expired session.' });
  }

  // 2. Validate request body
  const { category, prompt, projectContext } = req.body || {};
  if (!prompt || typeof prompt !== 'string' || prompt.trim().length < 5) {
    return res.status(400).json({ error: 'Describe your mechanic in at least 5 characters.' });
  }

  // 3. Check & reset server-side daily credits
  const { data: profile, error: profileErr } = await supabaseAdmin
    .from('profiles')
    .select('plan, daily_credits, last_reset_date')
    .eq('id', user.id)
    .single();

  if (profileErr || !profile) {
    return res.status(500).json({ error: 'Could not load user profile.' });
  }

  const today = new Date().toISOString().split('T')[0];
  let credits = profile.daily_credits;
  const maxDaily = profile.plan === 'pro' ? 50 : 5;

  if (profile.last_reset_date !== today) {
    credits = maxDaily;
    await supabaseAdmin
      .from('profiles')
      .update({ daily_credits: maxDaily, last_reset_date: today })
      .eq('id', user.id);
  }

  if (credits <= 0) {
    return res.status(429).json({
      error: `Daily limit reached (${maxDaily}/${maxDaily}). Credits reset at midnight UTC.`
    });
  }

  // 4. Call Gemini API with structured JSON output
  const userMessage = [
    `Category: ${category || 'Custom System'}`,
    projectContext ? `Project Context: ${JSON.stringify(projectContext)}` : '',
    `Mechanic Idea: ${prompt.trim()}`
  ].filter(Boolean).join('\n');

  try {
    const aiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [{ parts: [{ text: userMessage }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.4
          }
        })
      }
    );

    if (!aiRes.ok) {
      const errText = await aiRes.text();
      console.error('Gemini API error:', errText);
      return res.status(502).json({ error: 'AI generation failed. Please try again.' });
    }

    const aiData = await aiRes.json();
    const rawText = aiData?.candidates?.[0]?.content?.parts?.[0]?.text;
    const parsedOutput = JSON.parse(rawText);

    // 5. Deduct 1 credit server-side & save history
    const newCredits = credits - 1;
    await supabaseAdmin
      .from('profiles')
      .update({ daily_credits: newCredits })
      .eq('id', user.id);

    await supabaseAdmin.from('generations').insert({
      user_id: user.id,
      project_id: projectContext?.id || null,
      category: category || 'Custom System',
      prompt: prompt.trim(),
      output_json: parsedOutput
    });

    return res.status(200).json({
      ...parsedOutput,
      creditsRemaining: newCredits
    });
  } catch (err) {
    console.error('Handler error:', err);
    return res.status(500).json({ error: 'Unexpected server error during generation.' });
  }
}
