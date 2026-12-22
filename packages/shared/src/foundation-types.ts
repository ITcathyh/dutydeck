import { z } from 'zod';
import { channelBotBrands } from './configuration-primitives.js';

export const secretRefKinds = ['lark_app_secret', 'agent_env', 'generic'] as const;
export type SecretRefKind = (typeof secretRefKinds)[number];
export const secretRefStatuses = ['configured', 'invalid'] as const;
export type SecretRefStatus = (typeof secretRefStatuses)[number];
/** Provider metadata only. There is deliberately no value/secret/env field. */
export const secretRefMetadataSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  revision: z.number().int().positive(),
  kind: z.enum(secretRefKinds),
  provider: z.string().min(1),
  referenceKey: z.string().min(1),
  status: z.enum(secretRefStatuses),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
}).strict();
export type SecretRefMetadata = z.infer<typeof secretRefMetadataSchema>;
export const createSecretRefInputSchema = secretRefMetadataSchema.pick({
  id: true,
  kind: true,
  provider: true,
  referenceKey: true,
  status: true
}).strict();
export type CreateSecretRefInput = z.infer<typeof createSecretRefInputSchema>;
export const updateSecretRefInputSchema = z.object({
  expectedRevision: z.number().int().positive(),
  kind: z.enum(secretRefKinds).optional(),
  provider: z.string().min(1).optional(),
  referenceKey: z.string().min(1).optional(),
  status: z.enum(secretRefStatuses).optional()
}).strict().refine(input => Object.keys(input).some(key => key !== 'expectedRevision'), { message: 'At least one field must be updated' });
export type UpdateSecretRefInput = z.infer<typeof updateSecretRefInputSchema>;
export const channelBotStates = ['staged', 'disabled'] as const;
export type ChannelBotState = (typeof channelBotStates)[number];
/**
 * WP0 cannot represent an enabled listener or confirmed full trust. Later work
 * must introduce those transitions deliberately instead of relaxing this type.
 */
export const channelBotFoundationSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  revision: z.number().int().positive(),
  channel: z.literal('lark'),
  externalAppId: z.string().min(1),
  displayName: z.string().min(1),
  brand: z.enum(channelBotBrands),
  credentialRef: z.string().min(1).optional(),
  state: z.enum(channelBotStates),
  desiredListenerState: z.literal('disabled'),
  fullTrustConfirmed: z.literal(false),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
}).strict();
export type ChannelBotFoundation = z.infer<typeof channelBotFoundationSchema>;
export const createChannelBotInputSchema = channelBotFoundationSchema.pick({
  id: true,
  channel: true,
  externalAppId: true,
  displayName: true,
  brand: true,
  credentialRef: true,
  state: true
}).strict();
export type CreateChannelBotInput = z.infer<typeof createChannelBotInputSchema>;
export const updateChannelBotInputSchema = z.object({
  expectedRevision: z.number().int().positive(),
  externalAppId: z.string().min(1).optional(),
  displayName: z.string().min(1).optional(),
  brand: z.enum(channelBotBrands).optional(),
  credentialRef: z.string().min(1).nullable().optional(),
  state: z.enum(channelBotStates).optional()
}).strict().refine(input => Object.keys(input).some(key => key !== 'expectedRevision'), { message: 'At least one field must be updated' });
export type UpdateChannelBotInput = z.infer<typeof updateChannelBotInputSchema>;
export const channelBotBlockerCodes = [
  'channel_bot_credential_required',
  'channel_bot_credential_invalid',
  'channel_bot_credential_unreadable',
  'channel_bot_activation_unavailable'
] as const;
export type ChannelBotBlockerCode = (typeof channelBotBlockerCodes)[number];
export interface ChannelBotFoundationReadiness {
  credentialStatus: 'missing' | 'configured' | 'invalid' | 'unreadable';
  listenerEligible: false;
  blockers: Array<{ code: ChannelBotBlockerCode; message: string }>;
}
export type SecretRefAvailability = 'available' | 'missing' | 'unreadable' | 'unchecked';
export function getChannelBotFoundationReadiness(bot: ChannelBotFoundation, secretRef?: SecretRefMetadata, availability: SecretRefAvailability = 'unchecked'): ChannelBotFoundationReadiness {
  const blockers: ChannelBotFoundationReadiness['blockers'] = [];
  let credentialStatus: ChannelBotFoundationReadiness['credentialStatus'];
  if (!bot.credentialRef || !secretRef || secretRef.id !== bot.credentialRef) {
    credentialStatus = 'missing';
    blockers.push({ code: 'channel_bot_credential_required', message: 'A configured SecretRef is required' });
  } else if (secretRef.status !== 'configured') {
    credentialStatus = 'invalid';
    blockers.push({ code: 'channel_bot_credential_invalid', message: 'The referenced credential metadata is invalid' });
  } else if (availability === 'missing' || availability === 'unreadable') {
    credentialStatus = 'unreadable';
    blockers.push({ code: 'channel_bot_credential_unreadable', message: 'The referenced credential value is missing or unreadable' });
  } else {
    credentialStatus = 'configured';
  }
  blockers.push({ code: 'channel_bot_activation_unavailable', message: 'WP0 ChannelBots cannot activate a listener' });
  return { credentialStatus, listenerEligible: false, blockers };
}
export const publicChannelBotFoundationSchema = channelBotFoundationSchema.omit({ credentialRef: true }).extend({
  selectedSecretRefId: z.string().min(1).optional(),
  credentialStatus: z.enum(['missing', 'configured', 'invalid', 'unreadable']),
  blockerCodes: z.array(z.enum(channelBotBlockerCodes))
}).strict();
export type PublicChannelBotFoundation = z.infer<typeof publicChannelBotFoundationSchema>;
export function toPublicChannelBotFoundation(bot: ChannelBotFoundation, secretRef?: SecretRefMetadata, availability: SecretRefAvailability = 'unchecked'): PublicChannelBotFoundation {
  const readiness = getChannelBotFoundationReadiness(bot, secretRef, availability);
  return publicChannelBotFoundationSchema.parse({
    schemaVersion: bot.schemaVersion,
    id: bot.id,
    revision: bot.revision,
    channel: bot.channel,
    externalAppId: bot.externalAppId,
    displayName: bot.displayName,
    brand: bot.brand,
    selectedSecretRefId: bot.credentialRef,
    state: bot.state,
    desiredListenerState: bot.desiredListenerState,
    fullTrustConfirmed: bot.fullTrustConfirmed,
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
    credentialStatus: readiness.credentialStatus,
    blockerCodes: readiness.blockers.map(blocker => blocker.code)
  });
}
