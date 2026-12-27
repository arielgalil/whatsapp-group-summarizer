// Priority tags for a summary (experiment, per collection: collection.priority === true).
// Gemini Decision 1 (Decisions API) answers two yes/no questions per message: does it need something from me
// (important) and is there a deadline within about two days (urgent). The summary model then gets every
// message line with a tag, and is told to open the summary with the tagged items.
// Any failure returns null: the caller writes the ordinary summary.

export const PRIORITY_MODEL = 'gemini-decision-2';
export const MAX_PRIORITY_MESSAGES = 100; // ~450 tokens a message; the free tier allows 50,000 tokens a minute
export const THRESHOLD = 0.6;

// msgs: [{ group, sender, text }] in the order they will appear in the summary
export function buildDecisionRequest(msgs, today, context = '') {
  const lines = msgs.map((m, i) => `[${i + 1}] (${m.group}) ${m.sender}: ${String(m.text).replace(/\s+/g, ' ').slice(0, 600)}`);
  const ctx = String(context || '').trim();
  const ctxPart = ctx ? `\nהקשר רקע על המשתמש (להערכת רלוונטיות בלבד):\n${ctx.slice(0, 1200)}\n` : '';
  const input = `היום ${today}. לפניך הודעות מקבוצות וואטסאפ של עבודה, ממוספרות. אני המשתמש, ו"אני" בשם השולח הוא אני.${ctxPart}\n\n` + lines.join('\n');
  const questions = {};
  msgs.forEach((m, i) => {
    const n = i + 1;
    questions[`i${n}`] = {
      type: 'noul',
      instructions: `הודעה מספר [${n}]: האם היא מחייבת אותי (כאיש צוות) בפעולה, בתשובה או בהחלטה, או מעדכנת על שינוי שמשפיע על העבודה שלי?`,
      criteria: {
        true_description: 'הנחיה, משימה, נוהל, שינוי בלוח זמנים או במערכת, החלטה או מידע מקצועי שאני צריך לפעול לפיו, או פנייה ישירה אליי.',
        false_description: 'ברכה, תודה, שיחה כללית, תגובה, שאלה או בקשה אישית של מישהו אחר לקבוצה (טרמפ, המלצה, חיפוש), פרסומת, או מידע שלא דורש ממני כלום.'
      }
    };
    questions[`u${n}`] = {
      type: 'noul',
      instructions: `הודעה מספר [${n}]: האם יש בה משהו שאני צריך לעשות או לדעת עד היום, מחר או מחרתיים (מועד הגשה, אירוע, ישיבה, שינוי מיידי)?`,
      criteria: {
        true_description: 'מועד או אירוע שנוגע אליי בתוך יומיים, או בקשה ממני לתגובה מהירה.',
        false_description: 'אין מועד שנוגע אליי, המועד רחוק או כבר עבר, או שהדחיפות היא של מישהו אחר (למשל בקשת עזרה אישית לקבוצה).'
      }
    };
  });
  return { model: PRIORITY_MODEL, input, questions };
}

// returns [{ important, urgent, tag }] per message, or throws on a malformed response
export function parseDecision(data, count, threshold = THRESHOLD) {
  const a = data && data.answers;
  if (!a) throw new Error('no answers in response');
  const out = [];
  for (let n = 1; n <= count; n++) {
    const imp = a[`i${n}`]?.noul, urg = a[`u${n}`]?.noul;
    if (typeof imp !== 'number' || typeof urg !== 'number') throw new Error(`missing answer for message ${n}`);
    const important = imp >= threshold, urgent = urg >= threshold;
    out.push({ important: imp, urgent: urg, tag: important && urgent ? '🔴' : urgent ? '🟠' : important ? '🟡' : '' });
  }
  return out;
}

export async function prioritize(msgs, { apiKey, today, context = '', fetchImpl = fetch, timeoutMs = 45000 }) {
  if (!msgs.length || msgs.length > MAX_PRIORITY_MESSAGES) return null;
  const r = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/decisions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(buildDecisionRequest(msgs, today, context)),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!r.ok) throw new Error(`decisions ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const data = await r.json();
  return { tags: parseDecision(data, msgs.length), tokens: data.usage?.total_tokens || 0 };
}

export const PRIORITY_PROMPT = `\n\nסימוני עדיפות: חלק מההודעות מסומנות בתחילתן: 🔴 = חשוב ודחוף, 🟠 = דחוף, 🟡 = חשוב (דורש ממני משהו). ` +
  `פתח את הסיכום בחלק "🔴 חשוב ודחוף", אחריו "🟠 דחוף" ואחריו "🟡 חשוב", ובכל אחד שורה קצרה לכל נושא, עם מה צריך לעשות ועד מתי. ` +
  `השמט חלק שאין בו כלום. אחר כך כתוב את שאר הסיכום כרגיל, בלי לחזור על מה שכבר הופיע למעלה. הסימונים הם המלצה: אם הודעה מסומנת בבירור לא מתאימה, השמט אותה מהחלק.`;
