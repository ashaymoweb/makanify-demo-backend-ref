import { SendEmailCommand, SendRawEmailCommand } from '@aws-sdk/client-ses';
import { sesClient } from '@/lib/sesClient';
import config from '@/shared/config/config';
import { EmailRecipient, EmailAttachment } from './email.interfaces';
import { buildRawSesMimeMessage } from './sesMimeBuilder';

export interface SESEmailOptions {
    to: string | string[] | EmailRecipient[];
    cc?: string | string[] | EmailRecipient[];
    subject: string;
    htmlContent?: string;
    textContent?: string;
    attachments?: EmailAttachment[];
}

/**
 * Format email addresses for SES
 */
const formatEmailAddresses = (
    addresses: string | string[] | EmailRecipient[],
): string[] => {
    if (typeof addresses === 'string') {
        return [addresses];
    }

    if (Array.isArray(addresses)) {
        return addresses.map((addr) => {
            if (typeof addr === 'string') {
                return addr;
            }
            // Handle EmailRecipient format
            return addr.email;
        });
    }

    return [];
};

/**
 * Send email using AWS SES
 * @param options - Email options
 * @returns Promise with message ID or false on error
 */
export const sendSESEmail = async (
    options: SESEmailOptions,
): Promise<{ messageId: string } | false> => {
    try {
        const {
            to,
            cc,
            subject,
            htmlContent,
            textContent,
            attachments,
        } = options;

        const toAddresses = formatEmailAddresses(to);
        const ccAddresses = cc ? formatEmailAddresses(cc) : undefined;

        // If no attachments, use simple SendEmailCommand
        if (!attachments || attachments.length === 0) {
            const command = new SendEmailCommand({
                Source: config.ses.senderEmail,
                Destination: {
                    ToAddresses: toAddresses,
                    ...(ccAddresses && ccAddresses.length > 0 && {
                        CcAddresses: ccAddresses,
                    }),
                },
                Message: {
                    Subject: {
                        Data: subject,
                        Charset: 'UTF-8',
                    },
                    Body: {
                        ...(htmlContent && {
                            Html: {
                                Data: htmlContent,
                                Charset: 'UTF-8',
                            },
                        }),
                        ...(textContent && {
                            Text: {
                                Data: textContent,
                                Charset: 'UTF-8',
                            },
                        }),
                    },
                },
            });

            const response = await sesClient.send(command);
            console.debug('SES message ID:', response.MessageId);
            return { messageId: response.MessageId || 'unknown' };
        }

        const raw = await buildRawSesMimeMessage({
            fromName: config.ses.senderName,
            fromEmail: config.ses.senderEmail,
            to: toAddresses,
            cc: ccAddresses,
            subject,
            htmlContent,
            textContent,
            attachments,
        });

        const rawCommand = new SendRawEmailCommand({
            Source: config.ses.senderEmail,
            RawMessage: { Data: new Uint8Array(raw) },
        });

        const rawResponse = await sesClient.send(rawCommand);
        console.debug('SES raw message ID:', rawResponse.MessageId);
        return { messageId: rawResponse.MessageId || 'unknown' };
    } catch (error: unknown) {
        console.error('SES sendEmail error:', error);

        const err = error as { name?: string; message?: string };
        if (err.name === 'MessageRejected') {
            console.error('SES rejected the message:', err.message);
        } else if (err.name === 'MailFromDomainNotVerifiedException') {
            console.error('SES sender email not verified:', config.ses.senderEmail);
        }

        return false;
    }
};
