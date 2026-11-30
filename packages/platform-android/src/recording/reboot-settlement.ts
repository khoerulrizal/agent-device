import { isConfirmedCleanup } from '@agent-device/contracts/durable-resource';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { cleanupVerifiedAndroidEvidence } from './cleanup.ts';
import { decodeNativeManifest, type NativeManifest } from './manifest.ts';
import { observeRecordedRecorders } from './recorder-status.ts';

type Transport = Awaited<ReturnType<PlatformRuntimeHost['screenRecording']['android']['resolve']>>;

/**
 * Whether a device reboot ended a recording whose finish just failed, discarding what it left
 * (ADR 0040, ADR 0024 2.5). A plain reboot keeps the marker on `/sdcard`, so the proof does not ask
 * for the marker to be gone. It asks for a completed boot that began after the recorder was seen
 * running, read on both sides of the marker read, and for no recorder of this recording to be alive.
 *
 * Only a marker that names this recording's own fence, session, and device is discarded, through the
 * exact-owner cleanup. A marker that names another recording is left alone: this recording then has
 * no evidence left on the device. Anything short of the proof answers `false`, and the caller keeps
 * the finish failure for a retry.
 */
export async function settleRebootEndedAndroidRecording(
  params: Readonly<{
    transport: Transport;
    evidence: NativeManifest;
    manifestPath: string;
    recorderLiveAtMs: number | undefined;
  }>,
): Promise<boolean> {
  const { transport, evidence, manifestPath, recorderLiveAtMs } = params;
  if (recorderLiveAtMs === undefined) return false;
  const before = await transport.observeBootTimeMs();
  if (!before.observed || before.bootedAtMs <= recorderLiveAtMs) return false;
  const read = await transport.readManifest(manifestPath);
  if (read.status === 'unavailable') return false;
  const after = await transport.observeBootTimeMs();
  if (!after.observed || after.bootId !== before.bootId) return false;
  const marker = read.status === 'read' ? decodeNativeManifest(read.contents) : undefined;
  if (!marker || !sameRecording(marker, evidence)) return true;
  const recorders = await observeRecordedRecorders(transport, marker.chunks).catch(() => undefined);
  if (!recorders?.every(({ state }) => state !== 'owned-alive' && state !== 'uncertain'))
    return false;
  return isConfirmedCleanup(await cleanupVerifiedAndroidEvidence(transport, marker, manifestPath));
}

function sameRecording(marker: NativeManifest, evidence: NativeManifest): boolean {
  return (
    marker.fenceToken === evidence.fenceToken &&
    marker.fenceGeneration === evidence.fenceGeneration &&
    marker.sessionId === evidence.sessionId &&
    marker.deviceId === evidence.deviceId
  );
}
