import type { Session } from '@openfleet/shared';

const UNKNOWN_MODEL = 'model unknown';

type SessionModels = Pick<Session, 'model' | 'resolvedModel'>;

/** The model the current launch is observed to run; the requested one only ever appears labelled as requested. */
export function observedModelLabelOf({ model, resolvedModel }: SessionModels): string {
  if (resolvedModel) return resolvedModel;
  return model ? `${UNKNOWN_MODEL} · requested ${model}` : UNKNOWN_MODEL;
}

/** The observed model followed by the requested one, for a tooltip. */
export function modelHintOf(session: SessionModels): string {
  const { model, resolvedModel } = session;
  const hasBothModels = Boolean(model && resolvedModel);
  return hasBothModels ? `${resolvedModel} · requested ${model}` : observedModelLabelOf(session);
}
