import crypto from 'crypto';

/**
 * @file snsService.js
 * @description AWS SNS adapter using AWS Signature Version 4 over HTTPS Query API.
 * Supports SMS alerts, SNS Mobile Push Platform Endpoints (FCM/APNs), and Topics
 * using the existing AWS IAM credentials without requiring extra SDK packages.
 */

const SNS_API_VERSION = '2010-03-31';

const getAwsConfig = () => {
  const region = (process.env.AWS_SNS_REGION || process.env.AWS_REGION || '').trim();
  const accessKeyId = (
    process.env.AWS_SNS_ACCESS_KEY_ID ||
    process.env.AWS_ACCESS_KEY_ID ||
    ''
  ).trim();
  const secretAccessKey = (
    process.env.AWS_SNS_SECRET_ACCESS_KEY ||
    process.env.AWS_SECRET_ACCESS_KEY ||
    ''
  ).trim();
  const sessionToken = (process.env.AWS_SESSION_TOKEN || '').trim();

  return { region, accessKeyId, secretAccessKey, sessionToken };
};

export const isSnsConfigured = () => {
  const { region, accessKeyId, secretAccessKey } = getAwsConfig();
  return Boolean(region && accessKeyId && secretAccessKey);
};

export const getSnsStatus = (schoolSettings = null) => {
  const { region, accessKeyId, secretAccessKey } = getAwsConfig();
  const platformApplicationArn =
    schoolSettings?.snsPlatformApplicationArn ||
    process.env.AWS_SNS_PLATFORM_APPLICATION_ARN ||
    '';
  const platformApplicationArnIos =
    schoolSettings?.snsPlatformApplicationArnIos ||
    process.env.AWS_SNS_PLATFORM_APPLICATION_ARN_IOS ||
    '';

  return {
    credentialsConfigured: Boolean(region && accessKeyId && secretAccessKey),
    region: region || null,
    smsReady: Boolean(region && accessKeyId && secretAccessKey),
    mobilePushReady: Boolean(
      region &&
        accessKeyId &&
        secretAccessKey &&
        (platformApplicationArn || platformApplicationArnIos)
    ),
    hasAndroidPlatformArn: Boolean(platformApplicationArn),
    hasIosPlatformArn: Boolean(platformApplicationArnIos),
  };
};

/**
 * Normalizes a phone number to E.164 format.
 * Defaults 10-digit Indian mobile numbers to +91 unless SNS_DEFAULT_COUNTRY_CODE is overridden.
 */
export const normalizePhoneNumber = (rawPhone) => {
  const raw = String(rawPhone || '').trim();
  if (!raw) return '';
  if (raw.startsWith('+')) {
    const cleaned = `+${raw.slice(1).replace(/\D/g, '')}`;
    return cleaned.length >= 8 ? cleaned : '';
  }
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  const defaultCountryCode = (process.env.SNS_DEFAULT_COUNTRY_CODE || '+91').trim();
  const ccDigits = defaultCountryCode.replace(/\D/g, '') || '91';
  if (digits.length === 10) {
    return `+${ccDigits}${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return `+${ccDigits}${digits.slice(1)}`;
  }
  if (digits.length >= 11 && digits.length <= 15) {
    return `+${digits}`;
  }
  return '';
};

const sha256Hex = (value) =>
  crypto.createHash('sha256').update(value, 'utf8').digest('hex');

const hmac = (key, data) =>
  crypto.createHmac('sha256', key).update(data, 'utf8').digest();

const getSigningKey = (secretAccessKey, dateStamp, region, service) => {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
};

const decodeXmlEntities = (str = '') =>
  String(str)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

const extractXmlTag = (xml, tag) => {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(xml);
  return match ? decodeXmlEntities(match[1].trim()) : '';
};

/**
 * Executes a signed AWS SNS Query API request.
 */
async function callSnsApi(params) {
  const { region, accessKeyId, secretAccessKey, sessionToken } = getAwsConfig();
  if (!region || !accessKeyId || !secretAccessKey) {
    throw new Error('AWS SNS credentials or region are not configured.');
  }

  const host = `sns.${region}.amazonaws.com`;
  const endpoint = `https://${host}/`;

  const search = new URLSearchParams();
  search.append('Version', SNS_API_VERSION);
  Object.entries(params).forEach(([key, val]) => {
    if (val !== undefined && val !== null && val !== '') {
      search.append(key, String(val));
    }
  });
  const body = search.toString();

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const headersToSign = {
    'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
    host,
    'x-amz-date': amzDate,
    ...(sessionToken ? { 'x-amz-security-token': sessionToken } : {}),
  };

  const sortedHeaderKeys = Object.keys(headersToSign).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${headersToSign[k]}\n`)
    .join('');
  const signedHeaders = sortedHeaderKeys.join(';');
  const payloadHash = sha256Hex(body);

  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/sns/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSigningKey(secretAccessKey, dateStamp, region, 'sns');
  const signature = crypto
    .createHmac('sha256', signingKey)
    .update(stringToSign, 'utf8')
    .digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      'X-Amz-Date': amzDate,
      ...(sessionToken ? { 'X-Amz-Security-Token': sessionToken } : {}),
      Authorization: authorization,
    },
    body,
  });

  const text = await response.text();
  if (!response.ok) {
    const code = extractXmlTag(text, 'Code') || `HTTP_${response.status}`;
    const message = extractXmlTag(text, 'Message') || `AWS SNS error (${response.status})`;
    const err = new Error(message);
    err.code = code;
    err.statusCode = response.status;
    throw err;
  }

  return text;
}

/**
 * Send an SMS message via AWS SNS.
 */
export async function sendSms({
  phoneNumber,
  message,
  senderId = '',
  smsType = 'Transactional',
}) {
  const normalized = normalizePhoneNumber(phoneNumber);
  if (!normalized) {
    return { success: false, skipped: true, error: 'Invalid or empty phone number.' };
  }
  if (!isSnsConfigured()) {
    return { success: false, skipped: true, error: 'AWS SNS is not configured.' };
  }

  const cleanMessage = String(message || '').trim().slice(0, 1400);
  const params = {
    Action: 'Publish',
    PhoneNumber: normalized,
    Message: cleanMessage,
  };

  let attrIndex = 1;
  const resolvedSenderId = String(senderId || process.env.AWS_SNS_SMS_SENDER_ID || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 11);
  if (resolvedSenderId) {
    params[`MessageAttributes.entry.${attrIndex}.Name`] = 'AWS.SNS.SMS.SenderID';
    params[`MessageAttributes.entry.${attrIndex}.Value.DataType`] = 'String';
    params[`MessageAttributes.entry.${attrIndex}.Value.StringValue`] = resolvedSenderId;
    attrIndex += 1;
  }

  const resolvedType = smsType === 'Promotional' ? 'Promotional' : 'Transactional';
  params[`MessageAttributes.entry.${attrIndex}.Name`] = 'AWS.SNS.SMS.SMSType';
  params[`MessageAttributes.entry.${attrIndex}.Value.DataType`] = 'String';
  params[`MessageAttributes.entry.${attrIndex}.Value.StringValue`] = resolvedType;

  try {
    const xml = await callSnsApi(params);
    return {
      success: true,
      messageId: extractXmlTag(xml, 'MessageId'),
      phoneNumber: normalized,
    };
  } catch (err) {
    return {
      success: false,
      error: err.message,
      code: err.code,
      phoneNumber: normalized,
    };
  }
}

/**
 * Register a mobile device push token (FCM/APNs) as an AWS SNS Platform Endpoint.
 */
export async function registerPlatformEndpoint({
  token,
  platformApplicationArn,
  customUserData = '',
}) {
  if (!token || !platformApplicationArn) {
    throw new Error('Device token and AWS SNS PlatformApplicationArn are required.');
  }
  if (!isSnsConfigured()) {
    throw new Error('AWS SNS credentials are not configured on the server.');
  }

  try {
    const xml = await callSnsApi({
      Action: 'CreatePlatformEndpoint',
      PlatformApplicationArn: platformApplicationArn,
      Token: token,
      ...(customUserData ? { CustomUserData: String(customUserData).slice(0, 2048) } : {}),
    });

    return {
      success: true,
      endpointArn: extractXmlTag(xml, 'EndpointArn'),
    };
  } catch (err) {
    // Handle AWS SNS duplicate-token error when CustomUserData changed on an existing device
    const arnMatch = String(err.message || '').match(/arn:aws:sns:[^\s,;]+/);
    if (err.code === 'InvalidParameter' && arnMatch) {
      const existingArn = arnMatch[0];
      await callSnsApi({
        Action: 'SetEndpointAttributes',
        EndpointArn: existingArn,
        'Attributes.entry.1.key': 'Enabled',
        'Attributes.entry.1.value': 'true',
        ...(customUserData
          ? {
              'Attributes.entry.2.key': 'CustomUserData',
              'Attributes.entry.2.value': String(customUserData).slice(0, 2048),
            }
          : {}),
      }).catch(() => null);

      return {
        success: true,
        endpointArn: existingArn,
      };
    }
    throw err;
  }
}

/**
 * Publish a push notification directly to an AWS SNS Mobile Platform Endpoint ARN.
 */
export async function publishToEndpoint({
  endpointArn,
  title,
  message,
  data = {},
}) {
  if (!endpointArn) {
    return { success: false, skipped: true, error: 'Missing endpointArn' };
  }
  if (!isSnsConfigured()) {
    return { success: false, skipped: true, error: 'AWS SNS is not configured.' };
  }

  const snsPayload = {
    default: `${title}: ${message}`,
    GCM: JSON.stringify({
      notification: {
        title,
        body: message,
      },
      data,
    }),
    APNS: JSON.stringify({
      aps: {
        alert: { title, body: message },
        sound: 'default',
      },
      ...data,
    }),
    APNS_SANDBOX: JSON.stringify({
      aps: {
        alert: { title, body: message },
        sound: 'default',
      },
      ...data,
    }),
  };

  try {
    const xml = await callSnsApi({
      Action: 'Publish',
      TargetArn: endpointArn,
      MessageStructure: 'json',
      Message: JSON.stringify(snsPayload),
    });
    return {
      success: true,
      messageId: extractXmlTag(xml, 'MessageId'),
    };
  } catch (err) {
    const disabled =
      err.code === 'EndpointDisabled' ||
      err.code === 'NotFound' ||
      /disabled/i.test(err.message || '');
    return {
      success: false,
      disabled,
      code: err.code,
      error: err.message,
    };
  }
}

/**
 * Publish an alert to an AWS SNS Topic ARN (useful for future broadcast channels).
 */
export async function publishToTopic({ topicArn, subject = '', message }) {
  if (!topicArn || !isSnsConfigured()) {
    return { success: false, skipped: true, error: 'Topic ARN or AWS SNS missing.' };
  }
  try {
    const xml = await callSnsApi({
      Action: 'Publish',
      TopicArn: topicArn,
      ...(subject ? { Subject: String(subject).slice(0, 100) } : {}),
      Message: String(message || ''),
    });
    return {
      success: true,
      messageId: extractXmlTag(xml, 'MessageId'),
    };
  } catch (err) {
    return { success: false, code: err.code, error: err.message };
  }
}
