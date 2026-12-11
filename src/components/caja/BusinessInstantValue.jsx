import { getBusinessInstantPresentation } from '../../utils/businessTime';

const BusinessInstantValue = ({
  value,
  timeZone = null,
  missingText = 'Fecha no disponible',
  invalidText = 'Fecha inválida',
  futureText = 'Fecha futura'
}) => {
  const { status, dateTime, formatted } = getBusinessInstantPresentation(value, timeZone);
  if (status === 'missing') return <span>{missingText}</span>;
  if (status === 'invalid' || !dateTime || !formatted) return <span>{invalidText}</span>;

  const time = <time dateTime={dateTime}>{formatted}</time>;
  return status === 'future'
    ? <span className="caja-business-instant--future">{futureText}: {time}</span>
    : time;
};

export default BusinessInstantValue;
