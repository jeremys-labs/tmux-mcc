import { expect, it } from 'vitest';
import { answerOf, applyCheck, checkPrompt, type ConversationInput, conversationPrompt, mergePlans, planConversation, secondLook } from "./conversation-review.js";

const assert = (value: unknown) => expect(value).toBeTruthy();
const assertEquals = (actual: unknown, wanted: unknown) => expect(actual).toEqual(wanted);
const assertStringIncludes = (text: string, part: string) => expect(text).toContain(part);
const assertThrows = (run: () => unknown) => expect(run).toThrow();

const say = (...texts: string[]): ConversationInput => ({
  agent: "isla",
  agentNames: ["Hercule", "Nova"],
  messages: texts.map((text, i) => ({ id: `m${i + 1}`, at: "2026-12-06 21:19 ET", author: "Jeremy", text })),
});
const fact = (text: string, extra: Record<string, unknown> = {}) => ({ text, from: [1], topic: "t", understood: true, lasting: true, anothers_wish: false, sensitive: false, ...extra });
const reasonFor = (said: string, text: string, extra = {}) => planConversation({ facts: [fact(text, extra)] }, say(said)).review[0]?.reason ?? "saved";

it("a fact is saved with the ids of the messages behind it", () => {
  const plan = planConversation({ facts: [fact("Jeremy hates soup.", { from: [2] })] }, say("hi", "I hate soup"));
  assertEquals(plan, { save: [{ text: "Jeremy hates soup.", from: ["m2"], topic: "t" }], review: [], passed: ["m1"] });
});

it("a claim with no message of the person's behind it is never kept", () => {
  for (const from of [[], [9], "x"]) {
    const plan = planConversation({ facts: [fact("Jeremy likes jazz.", { from })] }, say("ok then"));
    assertEquals([plan.save.length, plan.review.length], [0, 0]);
  }
});

it("an unreadable answer fails instead of passing over everything", () => {
  assertThrows(() => planConversation({}, say("I hate soup")));
});

it("anything unclear, sensitive, unflagged or about someone's wish goes to a person", () => {
  assertStringIncludes(reasonFor("x", "A fact.", { sensitive: true }), "sensitive");
  assertStringIncludes(reasonFor("x", "A fact.", { sensitive: undefined }), "sensitive");
  assertStringIncludes(reasonFor("x", "A fact.", { anothers_wish: true }), "someone else");
  assertStringIncludes(reasonFor("x", "A fact.", { anothers_wish: undefined }), "someone else");
  assertStringIncludes(reasonFor("x", "A fact.", { understood: false }), "clear");
  assertStringIncludes(reasonFor("Yes please", "Jeremy wants the blue one."), "yes or no");
});

it("figures: the person's own, short years and the account name pass, invented ones don't", () => {
  assertEquals(reasonFor("It's a 66 Mustang", "Jeremy owns a 1966 Mustang."), "saved");
  assertStringIncludes(reasonFor("It's a 66 Mustang", "Jeremy owns a 1967 Mustang."), "1967");
  assertEquals(reasonFor("I weigh 238.0", "Jeremy weighed 238.0 on 2026-12-06."), "saved");
  assertStringIncludes(reasonFor("I weigh a lot", "Jeremy weighed 238.0."), "238.0");
  const guest = say("Stop after two tries");
  guest.messages[0].author = "edgeanalytics_33";
  assertEquals(planConversation({ facts: [fact("edgeanalytics_33 wants it to stop after two tries.")] }, guest).save.length, 1);
});

it("dates worked out from a day the person named pass, others don't", () => {
  assertEquals(reasonFor("No ravioli on Friday", "Jeremy wants no ravioli on Friday, Dec 11."), "saved");
  assertEquals(reasonFor("Here is the plan for the week", "Alison's plan for Dec 7-13, 2026 is set."), "saved");
  assertEquals(reasonFor("See you tomorrow", "Jeremy meets them on 2026-12-07."), "saved");
  assertStringIncludes(reasonFor("No ravioli please, thanks", "Jeremy wants no ravioli on Dec 11."), "11");
  assertStringIncludes(reasonFor("No ravioli on Friday", "Jeremy wants no ravioli on Jan 29."), "29");
});

it("a reason or contrast the person never gave goes to review", () => {
  assertStringIncludes(reasonFor("Nova should show me pending items", "Jeremy wants to see pending items, rather than the proposed newsletter."), "newsletter");
  assertStringIncludes(reasonFor("Do the first two", "Jeremy wants the first two, and not the third one."), "third");
  assertEquals(reasonFor("It's for a truck, not a mustang", "The gasket is for a truck rather than a Mustang."), "saved");
});

it("an agent is never family", () => {
  assertStringIncludes(reasonFor("Hercule has the account", "Jeremy gave his family member Hercule the account."), "one of our agents");
  assertEquals(reasonFor("Hercule has the account", "Jeremy gave Hercule the account."), "saved");
});

it("a fact already saved from this conversation is not saved again", () => {
  const input = { ...say("I hate soup"), saved: ["Jeremy hates soup"] };
  assertEquals(planConversation({ facts: [fact("Jeremy hates soup.")] }, input), { save: [], review: [], passed: [] });
});

it("the second look reads what was passed over and long messages, never bare replies", () => {
  const story = `I enjoyed the process. ${"One negative story about a tip. ".repeat(10)}`;
  const input = say("I hate soup", story, "ok thanks", "Drop the boat club");
  const first = planConversation({ facts: [fact("Jeremy hates soup."), fact("Jeremy enjoyed it.", { from: [2] }), fact("Not lasting.", { from: [4], lasting: false })] }, input);
  const next = secondLook(input, first)!;
  assertEquals(next.messages.map((m) => m.id), ["m2", "m4"]);
  assertEquals(next.earlier!.map((m) => m.id), ["m1", "m3"]);
  assertEquals(next.saved, ["Jeremy hates soup.", "Jeremy enjoyed it."]);

  const merged = mergePlans(first, planConversation({ facts: [fact("A guest got furious over a joke about a tip.")] }, next));
  assertEquals(merged.save.map((f) => [f.text, f.from[0]]).at(-1), ["A guest got furious over a joke about a tip.", "m2"]);
  assertEquals(merged.passed, ["m3", "m4"]);
  const found = planConversation({ facts: [fact("Jeremy wants the boat club dropped.", { from: [2] })] }, next);
  assertEquals(mergePlans(first, found).passed, ["m3"]);
  assertEquals(secondLook(say("ok"), planConversation({ facts: [] }, say("ok"))), null);
});

it("the second look knows what already waits for review", () => {
  const input = say("x".repeat(300));
  const first = planConversation({ facts: [fact("Unclear.", { understood: false })] }, input);
  assertEquals(secondLook(input, first)!.saved, ["Unclear."]);
});

it("a message too long to send whole is reviewed when nothing was kept, once", () => {
  const input = say("x".repeat(4001));
  const first = planConversation({ facts: [] }, input);
  assertEquals(first.review.length, 1);
  assertEquals(mergePlans(first, planConversation({ facts: [] }, secondLook(input, first)!)).review.length, 1);
});

it("the prompt carries short agent context, the agent names and the second question", () => {
  const input = say("yes");
  input.messages[0].before = "y".repeat(900);
  const [rules, data] = conversationPrompt(input);
  const sent = JSON.parse(data.content);
  assertEquals([sent.messages[0].agent_said_before.length, sent.ai_agents], [500, ["Hercule", "Nova"]]);
  assert(!rules.content.includes("second look"));
  assertStringIncludes(conversationPrompt(input, "second")[0].content, "still missing");
});

it("a fact with words like next week says when it was said", () => {
  const saved = (text: string, from = [1]) => {
    const input = say("x", "y");
    input.messages[1].at = "2026-12-09 08:00 ET";
    return planConversation({ facts: [fact(text, { from })] }, input).save[0].text;
  };
  assertEquals(saved("Jeremy flies next week."), "Jeremy flies next week (said on 2026-12-06).");
  assertEquals(saved("Jeremy currently has a truck.", [1, 2]), "Jeremy currently has a truck (said on 2026-12-09).");
  assertEquals(saved("Jeremy wants soup on Thursday"), "Jeremy wants soup on Thursday (said on 2026-12-06).");
  for (const text of ["On 2026-12-06 Jeremy flies next week.", "As of Dec 6, Jeremy still has it.", "On December 6, 2026, Jeremy has it now.", "Jeremy hates soup."]) assertEquals(saved(text), text);
  assertStringIncludes(planConversation({ facts: [fact("On Dec 9 Jeremy flies, he said today.")] }, say("on Dec 9")).save[0].text, "(said on 2026-12-06)");
  assertStringIncludes(planConversation({ facts: [fact("Jeremy flies on Dec 6, 2025, and is ill now.")] }, say("in 2025")).save[0].text, "(said on 2026-12-06)");
  assertStringIncludes(planConversation({ facts: [fact("It is unclear now.", { understood: false })] }, say("x")).review[0].text, "(said on 2026-12-06)");
});

it("the check corrects a wrong fact, and the correction passes the same rules", () => {
  const input = say("There is no salad in the plan. Add one?", "I hate soup", "x".repeat(4001));
  const plan = planConversation({
    facts: [fact("Jeremy wants no salad."), fact("Jeremy hates soup.", { from: [2] }), fact("Nova is mean.", { from: [2], anothers_wish: true })],
  }, input);
  const [rules, data] = checkPrompt(input, plan)!;
  assertStringIncludes(rules.content, "opposite");
  assertEquals(JSON.parse(data.content).notes, [
    { n: 1, text: "Jeremy wants no salad.", from: [1], not_their_words: ["wants"], came_up_later: [], dated_by_message: false, not_from_them: null },
    { n: 2, text: "Jeremy hates soup.", from: [2], not_their_words: ["hates"], came_up_later: [], dated_by_message: false, not_from_them: null },
    { n: 3, text: "Nova is mean.", from: [2], not_their_words: ["mean"], came_up_later: [], dated_by_message: false, not_from_them: null },
  ]);
  const check = (first: Record<string, unknown>, third: Record<string, unknown> = { right: true }) =>
    applyCheck({ checks: [{ fact: 1, ...first }, { fact: 2, right: true, text: null }, { fact: 3, ...third }] }, input, plan);

  assertEquals(check({ right: true }).save, plan.save);
  assertEquals(check({ right: true }).review.map((item) => item.reason).sort(), ["says what someone else thinks or wants", "too long to be read whole"]);
  assertEquals(check({ right: false, text: "Jeremy wants a salad today." }).save.map((f) => [f.text, f.from[0], f.topic]), [["Jeremy wants a salad today (said on 2026-12-06).", "m1", "t"], ["Jeremy hates soup.", "m2", "t"]]);
  const invented = check({ right: false, text: "Jeremy wants 57 salads." });
  assertEquals(invented.save.length, 1);
  assertStringIncludes(invented.review.map((item) => item.reason).join(), "57");
  assertStringIncludes(check({ right: false, text: null, why: "never said" }).review.map((item) => item.reason).join(), "never said");
  // A correction never gets something past a person that was held for them.
  const held = check({ right: true }, { right: false, text: "Nova is kind." });
  assertEquals([held.save.length, held.review.some((item) => item.text === "Nova is kind." && item.reason.includes("someone else"))], [2, true]);
});

it("a fact that was not checked is never saved", () => {
  const input = say("I hate soup"), plan = planConversation({ facts: [fact("Jeremy hates soup.")] }, input);
  for (const raw of [{}, { checks: [] }, { checks: [{ fact: 2, right: true }] }, { checks: [{ fact: 1, right: "yes" }] }, { checks: [null] }]) assertThrows(() => applyCheck(raw, input, plan));
  assertEquals(checkPrompt(input, planConversation({ facts: [] }, input)), null);
});

it("the check is told which words came from the agent, and which came up only later", () => {
  const input = say("Not that soup please", "Better");
  input.messages[0].before = "Tomato for Monday?";
  input.messages[1].before = "Then Lentil Stew it is.";
  const plan = planConversation({ facts: [fact("Jeremy rejects the Lentil soup."), fact("Jeremy rejects the Tomato soup."), fact("Jeremy likes Lentil.", { from: [2] })] }, input);
  assertEquals(JSON.parse(checkPrompt(input, plan)![1].content).notes.map((n: Record<string, unknown>) => [n.not_their_words, n.came_up_later]), [
    [["rejects", "Lentil"], ["Lentil"]],
    [["rejects", "Tomato"], []],
    [["likes", "Lentil"], []],
  ]);
});

it("a fact held for a figure is saved once the correction drops the figure", () => {
  const input = say("Take the late flight"), plan = planConversation({ facts: [fact("Jeremy takes the 19:45 flight.")] }, input);
  assertEquals(plan.review.length, 1);
  const after = (text: string) => applyCheck({ checks: [{ fact: 1, right: false, text }] }, input, plan);
  assertEquals(after("Jeremy takes the late flight.").save.length, 1);
  assertEquals(after("Jeremy takes the 19:50 flight.").save.length, 0);
});

it("an answer that was cut off fails, even when it looks complete", () => {
  const answer = (finish_reason: string, content: string | null) => () => answerOf({ choices: [{ finish_reason, message: { content } }] });
  assertEquals(answer("stop", '{"facts":[]}')(), { facts: [] });
  assertThrows(answer("length", '{"facts":[]}'), Error, "length");
  assertThrows(answer("stop", null), Error, "empty");
  assertThrows(() => answerOf({}), Error, "none");
});

it("the check is told when a note is dated by its message, not by the event", () => {
  const input = say("I started the book", "I finished it on Dec 1");
  const plan = planConversation({ facts: [fact("Jeremy started the book on 2026-12-06."), fact("Jeremy started it on December 6."), fact("Jeremy finished it on Dec 1.", { from: [2] }), fact("Jeremy reads.")] }, input);
  const notes = JSON.parse(checkPrompt(input, plan)![1].content).notes;
  assertEquals(notes.map((n: Record<string, unknown>) => n.dated_by_message), [true, true, false, false]);
});

it("a day counts as the person's own however it is written, and other figures don't", () => {
  for (const day of ["7 December 2026", "Dec 7", "12/7", "2026-12-07"]) assertEquals(reasonFor("I vote tomorrow", `Jeremy votes on ${day}.`), "saved");
  assertStringIncludes(reasonFor("I vote tomorrow", "Jeremy votes on 7 March 2027."), "figure");
  assertStringIncludes(reasonFor("Less rice tonight", "Jeremy wants 3/4 cup of rice."), "the figure 3");
  assertEquals(planConversation({ facts: [fact("Jeremy will vote today, 6 December 2026.")] }, say("I vote today")).save[0].text, "Jeremy will vote today, 6 December 2026.");
});

it("the check is told which part the person never gave", () => {
  const input = say("We are both in Seattle");
  const plan = planConversation({ facts: [fact("Both are in Seattle, rather than one of them travelling alone.")] }, input);
  assertEquals(JSON.parse(checkPrompt(input, plan)![1].content).notes[0].not_from_them, '"rather than one of them travelling alone"');
  const checked = applyCheck({ checks: [{ fact: 1, right: false, text: "Both are in Seattle.", why: "x" }] }, input, plan);
  assertEquals([checked.save.map((f) => f.text), checked.review], [["Both are in Seattle."], []]);
});
