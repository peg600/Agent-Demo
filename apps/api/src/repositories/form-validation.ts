import type { ConsultationFields } from '@gard/contracts';
import type { PoolClient } from 'pg';

export const formValidationMessages = {
  FORM_INVALID_CONTACT: '请输入有效的手机号或邮箱。',
  FORM_INVALID_AUCTION: '拍场已结束或不可预约，请重新选择。',
  FORM_CONSENT_REQUIRED: '请先确认同意联系，再提交预约。',
  FORM_VALIDATION: '请补全预约的必填信息后再确认。',
  FORM_VERSION_CONFLICT: '草稿已更新，请核对最新版本后重试。',
} as const;

export function validContact(value: string) {
  return (
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ||
    (/^\+?[0-9][0-9 ()-]{5,25}[0-9]$/.test(value) && value.replace(/\D/g, '').length >= 7)
  );
}

export async function validAuction(client: PoolClient, id: string, now: Date) {
  const result = await client.query(
    'SELECT a.id FROM app.auctions a JOIN app.auction_events e ON e.id = a.event_id WHERE a.id = $1 AND a.is_demo = true AND e.is_demo = true AND a.ends_at > $2',
    [id, now],
  );
  return !!result.rows[0];
}

export async function findInvalidFormField(
  client: PoolClient,
  fields: Pick<ConsultationFields, 'contact' | 'auctionSessionId'>,
  now: Date,
) {
  if (fields.contact && !validContact(fields.contact)) return 'FORM_INVALID_CONTACT';
  if (fields.auctionSessionId && !(await validAuction(client, fields.auctionSessionId, now)))
    return 'FORM_INVALID_AUCTION';
  return null;
}
