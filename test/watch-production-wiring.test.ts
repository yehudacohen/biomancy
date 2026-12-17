// Parse the actual staged CLI; do not run the compiler or a process owner.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const file = path.join(import.meta.dir, '../src/cli.ts');
const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const all: ts.Node[] = [];
function collect(node: ts.Node): void { all.push(node); ts.forEachChild(node, collect); }
collect(source);
const calls = all.filter(ts.isCallExpression);
function namedCall(root: ts.Node, name: string): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) found.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return found;
}
function verifyCause(callback: ts.Node | undefined): void {
  expect(callback && ts.isArrowFunction(callback)).toBe(true);
  if (!callback || !ts.isArrowFunction(callback)) throw new Error('Missing production callback');
  expect(callback.parameters).toHaveLength(1);
  const parameter = callback.parameters[0]!.name.getText(source);
  const failures = namedCall(callback, 'signalFailure');
  expect(failures).toHaveLength(1);
  const wrapped = failures[0]!.arguments[0];
  expect(wrapped && ts.isNewExpression(wrapped)).toBe(true);
  if (!wrapped || !ts.isNewExpression(wrapped)) throw new Error('Missing cause wrapper');
  const options = wrapped.arguments?.[1];
  expect(options && ts.isObjectLiteralExpression(options)).toBe(true);
  if (!options || !ts.isObjectLiteralExpression(options)) throw new Error('Missing error options');
  expect(options.properties.some((property) => ts.isShorthandPropertyAssignment(property) && property.name.text === parameter)).toBe(true);
}

test('actual custody and leader callbacks pass their original cause to the common failure mechanism', () => {
  const custody = calls.filter((call) => ts.isIdentifier(call.expression) && call.expression.text === 'createCommandCustodyParent');
  expect(custody).toHaveLength(1);
  verifyCause(custody[0]!.arguments[1]);
  const leader = calls.filter((call) => ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'then' &&
    ts.isCallExpression(call.expression.expression) && ts.isPropertyAccessExpression(call.expression.expression.expression) &&
    call.expression.expression.expression.name.text === 'recordStarted');
  expect(leader).toHaveLength(1);
  verifyCause(leader[0]!.arguments[1]);
  const signal = all.find((node) => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'signalFailure');
  expect(signal && namedCall(signal, 'notifyEnvironmentFailure').length).toBe(1);
  const queue = calls.filter((call) => ts.isIdentifier(call.expression) && call.expression.text === 'createWatchRefreshQueue');
  expect(queue).toHaveLength(1);
  const reporter = queue[0]!.arguments[1]!;
  expect(namedCall(reporter, 'reportWatchRefreshFailure')).toHaveLength(1);
  const sourceFailure = namedCall(reporter, 'signalFailure');
  expect(sourceFailure).toHaveLength(1);
  expect(ts.isArrowFunction(sourceFailure[0]!.arguments[1]!)).toBe(true);
});

test('actual tool watcher callbacks use the common stop path and cleanup marks each close', () => {
  const watches = calls.filter((call) => ts.isIdentifier(call.expression) && call.expression.text === 'watch');
  const expected = [
    'path.dirname(compilerFile)', 'path.dirname(segment)', 'path.dirname(runtimeFile)',
    'capturedLaunch.directory', 'actor', 'directory',
  ];
  for (const watched of expected) {
    const matches = watches.filter((call) => call.arguments[0]?.getText(source) === watched);
    expect(matches).toHaveLength(1);
    const callback = matches[0]!.arguments[matches[0]!.arguments.length - 1]!;
    expect(namedCall(callback, 'signalFailure').length + namedCall(callback, 'launchChanged').length).toBeGreaterThan(0);
  }
  const launch = all.find((node) => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'launchChanged');
  expect(launch && namedCall(launch, 'signalFailure').length).toBe(1);
  const signal = all.find((node) => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'signalFailure');
  expect(signal && namedCall(signal, 'notifyEnvironmentFailure').length).toBe(1);
  const closes = calls.filter((call) => ts.isPropertyAccessExpression(call.expression) &&
    ts.isIdentifier(call.expression.expression) && call.expression.expression.text === 'watchFailure' && call.expression.name.text === 'close');
  expect(closes.map((call) => call.arguments[0]!.getText(source).replace(/!$/, '')).sort()).toEqual([
    'watcher', 'compilerWatcher', 'item', 'runtimeWatcher', 'runtimeLaunchWatcher', 'runtimeLaunchParentWatcher', 'item',
  ].sort());
});

test('producer setup uncertainty retains custody and final aggregation follows lock settlement', () => {
  const catches = all.filter(ts.isCatchClause).filter((node) => namedCall(node, 'classifyCaughtEnvironmentFailure').length > 0);
  expect(catches).toHaveLength(1);
  expect(catches[0]!.getText(source)).toContain('publicationUnsettled = true');
  expect(catches[0]!.getText(source)).toContain('classifyCaughtEnvironmentFailure(error, commandCustody !== undefined, launchAttempted, secondaryFailures)');
  expect(catches[0]!.getText(source).indexOf('runFailure = asynchronousFailure.firstOr(error)'))
    .toBeLessThan(catches[0]!.getText(source).indexOf('classifyCaughtEnvironmentFailure'));
  const classifier = all.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'classifyCaughtEnvironmentFailure');
  expect(classifier?.getText(source)).toContain('error instanceof CommandCustodyCleanupError');
  expect(classifier?.getText(source)).toContain('error instanceof WatcherAcquisitionUncertainError');
  expect(classifier?.getText(source)).toContain('catch { uncertain = true; }');
  expect(classifier?.getText(source)).toContain('secondary.push(new FailureClassificationUncertainError())');
  const custodySettlement = calls.filter((call) => ts.isIdentifier(call.expression) && call.expression.text === 'settleCommandCustody');
  const lockSettlement = calls.filter((call) => ts.isIdentifier(call.expression) && call.expression.text === 'settleRuntimeAndActorLock');
  const finalAggregation = calls.filter((call) => ts.isIdentifier(call.expression) && call.expression.text === 'finalizeEnvironmentFailures');
  expect(custodySettlement).toHaveLength(1); expect(lockSettlement).toHaveLength(1); expect(finalAggregation).toHaveLength(1);
  expect(lockSettlement[0]!.getStart(source)).toBeGreaterThan(custodySettlement[0]!.getStart(source));
  expect(finalAggregation[0]!.getStart(source)).toBeGreaterThan(lockSettlement[0]!.getStart(source));
  const stopReport = calls.filter((call) => ts.isIdentifier(call.expression) && call.expression.text === 'reportSettledEnvironmentStop');
  expect(stopReport).toHaveLength(1);
  const stopGroup = all.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'stopGroup');
  expect(stopGroup).toBeDefined();
  const custodyClose = calls.filter((call) => call.getStart(source) > stopGroup!.getStart(source) &&
    call.getEnd() < stopGroup!.getEnd() && call.getText(source) === 'commandCustody?.close()');
  expect(custodyClose).toHaveLength(1);
  expect(stopReport[0]!.getStart(source)).toBeGreaterThan(custodyClose[0]!.getStart(source));
  expect(custodySettlement[0]!.arguments[3]?.getText(source)).toBe('custodyStopReport.reported()');
  const emit = calls.filter((call) => call.expression.getText(source) === 'custodyStopReport.emit');
  expect(emit).toHaveLength(1);
  expect(emit[0]!.arguments[0]?.getText(source)).toBe('commandRegistration');
  expect(emit[0]!.getStart(source)).toBeGreaterThan(stopReport[0]!.getStart(source));
  expect(emit[0]!.getEnd()).toBeLessThan(stopReport[0]!.getEnd());
  const finalReporter = calls.filter((call) => ts.isIdentifier(call.expression) && call.expression.text === 'reportCliFailure');
  expect(finalReporter).toHaveLength(1);
  const reportingFunction = all.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'reportCliFailure');
  expect(reportingFunction?.getText(source)).toContain('candidate instanceof FailureClassificationUncertainError');
  expect(reportingFunction?.getText(source)).toContain('discoveryUncertain || classificationUncertain');
  const entrypoint = all.find((node) => ts.isIfStatement(node) && node.expression.getText(source) === 'import.meta.main');
  expect(entrypoint?.getText(source)).toContain('process.exitCode = 1');
  expect(entrypoint?.getText(source)).toContain('process.exitCode = reportCliFailureExitCode(error)');
  const failureCode = all.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'reportCliFailureExitCode');
  expect(failureCode && namedCall(failureCode, 'reportCliFailure').length).toBe(1);
  expect(failureCode?.getText(source)).toContain("report === 'failed' || report === 'unavailable'");
});

test('project binding adds no unprotected listener and cleanup uses the binding', () => {
  const binding = all.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'bindProjectWatcher');
  expect(binding).toBeDefined();
  expect(binding!.getText(source)).not.toContain('.on(');
  expect(binding!.getText(source)).toContain('active && !failure.first()');
  expect(binding!.getText(source)).toContain('active = false; failure.close(watcher)');
  const cleanup = all.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'closeRefreshWatchers');
  expect(cleanup?.getText(source)).toContain('if (projectWatch) closers.push(() => projectWatch!.close())');
});

test('actual launch, intent and PID records use the shared custody writer', () => {
  const custodyFile = path.join(import.meta.dir, '../src/custody-parent.ts');
  const custodySource = ts.createSourceFile(custodyFile, readFileSync(custodyFile, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const recordCalls: ts.CallExpression[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'publishExact') recordCalls.push(node);
    ts.forEachChild(node, visit);
  }
  visit(custodySource);
  const destinations = recordCalls.map((call) => call.arguments[1]?.getText(custodySource) ?? '');
  expect(destinations).toContain("'environment-launch.json'");
  expect(destinations.some((name) => name.includes('.intent.record'))).toBe(true);
  expect(destinations.some((name) => name.includes('.intent.ack'))).toBe(true);
  expect(destinations.some((name) => name.includes('.started.record'))).toBe(true);
  expect(destinations.some((name) => name.includes('.started.ack'))).toBe(true);
});
