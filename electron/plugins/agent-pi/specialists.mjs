// Only the selected procedure enters the prompt. No fallback text on the efficiency path.
const specialists = new Map([
  ['design', {
    procedure: 'Frame the decision, constraints and affected users. Compare distinct alternatives against the same criteria. Trace pivotal claims to primary sources and seek evidence that could change the choice.',
    check: 'Would changing the weakest assumption reverse the recommendation?',
  }],
  ['stem', {
    procedure: 'Specify the domain, assumptions and units. Derive the result from governing relations. Check independently by substitution, dimensions or a limiting case. A numerical example cannot establish a general proof.',
    check: 'Does the revised result satisfy the original constraints at the boundaries?',
  }],
  ['neural', {
    procedure: 'Choose a metric for the target error. Split by entity or time as needed. Fit transforms on training data only. Vary one factor against a baseline on the same validation split. Reserve test data for final scoring.',
    check: 'Check tensor and target shapes at the loss and look for leakage across splits.',
  }],
  ['twin', {
    procedure: 'Define the operating range and error tolerance. Align simulated and measured signals in time, coordinates and units. Calibrate on one set of runs. Evaluate residuals on independent real runs across conditions.',
    check: 'Do held-out measurements reveal bias, lag or drift beyond tolerance?',
  }],
  ['harness', {
    procedure: 'Locate the failure or cost in a trace. Vary one component on a fixed task set. Compare success, tool calls, latency and token counts by category (cached input, fresh input, output). Label estimates separately.',
    check: 'Did any previously passing task regress? Are savings backed by comparable runs?',
  }],
  ['coding', {
    procedure: 'Trace the requested behavior through callers and tests. For bugs, reproduce the failure before fixing its cause. Keep the diff focused. Test the changed path and a neighboring case.',
    check: 'Would the test catch the original failure? Check the diff for unintended edits.',
  }],
  ['media', {
    procedure: 'Map frame presentation timestamps and audio samples to a common timeline, retaining source offsets. Inspect both sides of key events. Separate observations from inference. Compare early and late sync to detect drift.',
    check: 'Check the edited boundaries for missing frames, audible gaps or sync shifts.',
  }],
  ['writing', {
    procedure: 'Identify the audience, medium and intended effect. Preserve the author’s voice and facts. Order ideas to build toward the ending, cut repetition and check scripts for spoken rhythm and timing.',
    check: 'Does the opening still fit the ending? Check transitions and continuity of voice.',
  }],
  ['marketing', {
    procedure: 'Connect an audience need to a supported benefit and a next step suited to the channel. For experiments, define the success metric and isolate one variable. Treat expected lift as a hypothesis.',
    check: 'Is each claim supported? Does the metric measure the intended customer action?',
  }],
]);

export function specialistInstructions(mode) {
  const entry = specialists.get(mode);
  return entry ? 'Respect the requested language and scope. Skip irrelevant or unavailable steps. ' + entry.procedure : '';
}

export function specialistCheck(mode) {
  return specialists.get(mode)?.check ?? '';
}
