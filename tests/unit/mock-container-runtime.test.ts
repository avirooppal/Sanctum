import { describe, expect, it } from 'vitest';
import { MockContainerRuntime } from '@sanctum/core/computer';

describe('MockContainerRuntime', () => {
  it('supports on-demand start, browser actions, login gates, human takeover, stop, and freezeAll', async () => {
    let fakeClockMs = 1_700_000_000_000;
    const runtime = new MockContainerRuntime({
      now: () => fakeClockMs,
      pages: [
        {
          url: 'https://shop.example.com/login',
          title: 'Sign In',
          dom: '<html><body><form><input type="password" id="pw" /></form></body></html>',
          loginGate: true,
          loginGateReason: 'Login form detected',
        },
      ],
    });

    // On-demand start
    const session = await runtime.ensureRunning('bot_1');
    expect(session.status).toBe('running');
    expect(session.novncWsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/websockify$/);

    // Navigate to login gate page
    const nav = await runtime.execBrowserAction('bot_1', {
      type: 'navigate',
      url: 'https://shop.example.com/login',
    });
    expect(nav.ok).toBe(true);
    expect(nav.loginGateDetected).toBe(true);
    expect(nav.loginGateReason).toBe('Login form detected');

    // Idle tracking advances with clock
    fakeClockMs += 5_000;
    expect(runtime.getIdleMs('bot_1')).toBe(5_000);

    // Pause for human takeover blocks bot actions
    await runtime.pauseForHuman('bot_1');
    expect(runtime.getSession('bot_1')?.status).toBe('paused_for_human');

    const blocked = await runtime.execBrowserAction('bot_1', { type: 'snapshot_dom' });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('paused for human takeover');

    // Resume from human restores actions
    await runtime.resumeFromHuman('bot_1');
    expect(runtime.getSession('bot_1')?.status).toBe('running');

    const snap = await runtime.execBrowserAction('bot_1', { type: 'snapshot_dom' });
    expect(snap.ok).toBe(true);
    expect(snap.domSnapshot).toContain('type="password"');

    // freezeAll pauses all running containers
    await runtime.ensureRunning('bot_2');
    await runtime.freezeAll();
    expect(runtime.freezeCount).toBe(1);
    expect(runtime.getSession('bot_1')?.status).toBe('paused_for_human');
    expect(runtime.getSession('bot_2')?.status).toBe('paused_for_human');

    // stop transitions container to stopped
    await runtime.stop('bot_1');
    expect(runtime.getSession('bot_1')?.status).toBe('stopped');
    const afterStop = await runtime.execBrowserAction('bot_1', { type: 'snapshot_dom' });
    expect(afterStop.ok).toBe(false);
  });
});
