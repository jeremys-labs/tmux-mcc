import { describe, expect, it, vi } from 'vitest';
import { ClaudeNotDeliveredError } from './runtime-claude-delivery.js';
import { createDeliveryIncident } from './runtime-delivery-incident.js';

const MIN = 60_000;
const stuck = (key: string) => new ClaudeNotDeliveredError(key, 'our text is in the input box', false);
const busy = (key: string) => new ClaudeNotDeliveredError(key, 'Claude is working', true);

function setup() {
  let t = 0;
  const report = vi.fn();
  const incident = createDeliveryIncident({ report, now: () => t });
  return { report, incident, at: (minutes: number) => { t = minutes * MIN; } };
}

describe('reporting a message that does not get through', () => {
  it('reports after ten minutes, once, however long it goes on', () => {
    const { report, incident, at } = setup();
    for (let m = 0; m <= 140; m += 2) { at(m); incident.failed('mail a', stuck('mail a')); }
    expect(report.mock.calls).toEqual([['mail a', 'our text is in the input box', 10]]);
  });

  it('stays quiet at nine minutes', () => {
    const { report, incident, at } = setup();
    incident.failed('mail a', stuck('mail a')); at(9); incident.failed('mail a', stuck('mail a'));
    expect(report).not.toHaveBeenCalled();
  });

  it('counts the messages waiting behind it as the same incident', () => {
    const { report, incident, at } = setup();
    for (let m = 0; m <= 40; m += 2) { at(m); incident.failed('mail a', stuck('mail a')); incident.failed('mail b', stuck('mail b')); }
    expect(report).toHaveBeenCalledOnce();
  });

  it('reports the next incident after something got through', () => {
    const { report, incident, at } = setup();
    for (let m = 0; m <= 12; m += 2) { at(m); incident.failed('mail a', stuck('mail a')); }
    incident.delivered('mail a');
    for (let m = 14; m <= 26; m += 2) { at(m); incident.failed('mail b', stuck('mail b')); }
    expect(report.mock.calls.map((call) => call[0])).toEqual(['mail a', 'mail b']);
  });

  it('does not repeat a message that keeps failing while others get through', () => {
    const { report, incident, at } = setup();
    for (let m = 0; m <= 60; m += 2) { at(m); incident.failed('mail a', stuck('mail a')); incident.delivered(`mail ${m}`); }
    expect(report).toHaveBeenCalledOnce();
  });

  it('does not count time in which the agent works, up to three hours', () => {
    const { report, incident, at } = setup();
    incident.failed('mail a', stuck('mail a'));
    for (let m = 2; m <= 178; m += 2) { at(m); incident.failed('mail a', busy('mail a')); }
    expect(report).not.toHaveBeenCalled();
    at(180); incident.failed('mail a', busy('mail a'));
    expect(report).toHaveBeenCalledWith('mail a', 'Claude is working', 180);
  });

  it('reports in time when a long backlog fails one message after the other', () => {
    const { report, incident, at } = setup();
    for (let i = 0; i < 100; i += 1) { at(i * 1.5); incident.failed(`mail ${i}`, stuck(`mail ${i}`)); }
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0][2]).toBeLessThanOrEqual(12);
  });

  it('reports a message that keeps failing even when others get through in between', () => {
    const { report, incident, at } = setup();
    for (let m = 0; m <= 8; m += 2) { at(m); incident.failed('mail a', stuck('mail a')); incident.delivered(`mail ${m}`); }
    expect(report).not.toHaveBeenCalled();
    at(10); incident.failed('mail a', stuck('mail a'));
    expect(report).toHaveBeenCalledWith('mail a', 'our text is in the input box', 10);
  });

  it('does not count work seen while another message waited', () => {
    const { report, incident, at } = setup();
    at(0); incident.failed('mail a', stuck('mail a'));
    for (let m = 1; m <= 11; m += 1) { at(m); incident.failed(`mail ${m}`, busy(`mail ${m}`)); }
    at(12); incident.failed('mail a', stuck('mail a'));
    expect(report).not.toHaveBeenCalled();
    at(22); incident.failed('mail a', stuck('mail a'));
    expect(report).toHaveBeenCalledOnce();
  });
});
