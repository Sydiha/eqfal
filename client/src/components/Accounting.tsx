import { Accounting as AccountingCore } from './AccountingCore';
import { AccountClassificationPanel } from './AccountClassificationPanel';

interface Props {
  canView: boolean;
  canCreateChart: boolean;
  canEditChart: boolean;
  canCreateJournal: boolean;
  canEditJournal: boolean;
  canPost: boolean;
  canCloseYear?: boolean;
  onUnauthorized: () => void;
}

export function Accounting({canCloseYear=false,...props}:Props){
  return <AccountingCore
    {...props}
    accountsFooter={<AccountClassificationPanel
      canView={props.canView}
      canManage={props.canEditChart}
      onUnauthorized={props.onUnauthorized}
      autoOpen
      canCloseYear={canCloseYear}
    />}
  />;
}
