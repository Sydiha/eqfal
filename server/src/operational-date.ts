export const OPERATIONAL_TIME_ZONE='Asia/Riyadh';

/** SQL for the operational calendar day. CURRENT_DATE follows the database session zone and is still yesterday between 00:00 and 03:00 in Riyadh. */
export const OPERATIONAL_TODAY_SQL=`(NOW() AT TIME ZONE '${OPERATIONAL_TIME_ZONE}')::date`;

export function operationalDate(now=new Date()):string{
  const parts=new Intl.DateTimeFormat('en-CA',{
    timeZone:OPERATIONAL_TIME_ZONE,
    year:'numeric',
    month:'2-digit',
    day:'2-digit',
  }).formatToParts(now);
  const value=(type:Intl.DateTimeFormatPartTypes)=>parts.find(part=>part.type===type)?.value;
  const year=value('year'),month=value('month'),day=value('day');
  if(!year||!month||!day)throw new Error('Could not resolve operational date');
  return `${year}-${month}-${day}`;
}
