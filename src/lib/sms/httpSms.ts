import { supabaseAdmin } from '@/lib/supabase/adminClient'

export interface SmsLogMeta {
    patientName?: string
    messageType?: 'confirmation' | 'reminder'
}

export interface SendHttpSmsParams {
    phone: string
    message: string
    from: string
    sendAt?: string
    logMeta?: SmsLogMeta
}

export interface SendHttpSmsResult {
    ok: boolean
    status: number
    data: unknown
}

/** Normalize Philippine mobile numbers to E.164 (+63XXXXXXXXXX). */
export function formatPhPhone(phone: string): string {
    let formatted = phone.trim()
    if (formatted.startsWith('0')) {
        formatted = '+63' + formatted.slice(1)
    } else if (formatted.startsWith('63') && !formatted.startsWith('+')) {
        formatted = '+' + formatted
    }
    return formatted
}

/** Replace template placeholders with appointment values. */
export function renderSmsTemplate(
    template: string,
    vars: {
        patientName: string
        appointmentDate: string
        appointmentTime: string
    }
): string {
    return template
        .replace(/{patient_name}/g, vars.patientName)
        .replace(/{appointment_date}/g, vars.appointmentDate)
        .replace(/{appointment_time}/g, vars.appointmentTime)
}

/** Convert DB time "09:00:00" -> display time "9:00 AM". */
export function formatDbTimeToDisplay(dbTime: string): string {
    const [hStr, mStr] = dbTime.split(':')
    let h = parseInt(hStr, 10)
    const m = mStr ?? '00'
    const period = h >= 12 ? 'PM' : 'AM'
    if (h === 0) h = 12
    else if (h > 12) h -= 12
    return `${h}:${m} ${period}`
}

/** Convert ISO date "2026-12-27" -> readable date "Sunday, December 27, 2026" in PH time. */
export function formatIsoDateToReadable(dateISO: string): string {
    const date = new Date(`${dateISO}T12:00:00+08:00`)
    return date.toLocaleDateString('en-US', {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'Asia/Manila',
    })
}

/**
 * Send an SMS via httpSMS and record it in `sms_logs` (status = 'pending').
 * The httpSMS webhook updates the status to 'sent' or 'failed' later.
 */
export async function sendHttpSms({
    phone,
    message,
    from,
    sendAt,
    logMeta,
}: SendHttpSmsParams): Promise<SendHttpSmsResult> {
    const formattedPhone = formatPhPhone(phone)

    const payload: Record<string, unknown> = {
        content: message,
        encrypted: false,
        from: from || '',
        request_id: crypto.randomUUID(),
        to: formattedPhone,
    }

    if (sendAt) {
        payload.send_at = sendAt
    }

    const res = await fetch('https://api.httpsms.com/v1/messages/send', {
        method: 'POST',
        headers: {
            'x-api-Key': process.env.HTTPSMS_API_KEY || '',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
    })

    const data = await res.json().catch(() => null)

    const messageId =
        data && typeof data === 'object' && 'data' in data
            ? (data as { data?: { id?: string } }).data?.id
            : undefined

    if (res.ok && logMeta && messageId) {
        const nowIso = new Date().toISOString()
        const { error: logError } = await supabaseAdmin
            .from('sms_logs')
            .insert({
                message_id: messageId,
                patient_name: logMeta.patientName ?? null,
                patient_phone: formattedPhone,
                message_type: logMeta.messageType ?? 'confirmation',
                content: message,
                status: 'pending',
                sent_at: nowIso,
                updated_at: nowIso,
            })

        if (logError) {
            console.error('Failed to log SMS:', logError.message)
        }
    }

    return { ok: res.ok, status: res.status, data }
}
