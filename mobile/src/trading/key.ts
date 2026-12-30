/**
 * The approval key, read off the laptop's screen. With it this phone signs
 * each Approve and Reject; without it, it can only look.
 */
import { deleteItem, getPrivateItem, PRIVATE, setPrivateItem } from '../state/keychain';

const KEY = 'tuskledger_approval_key';

export const saveApprovalKey = (key: string) => setPrivateItem(KEY, key);
export const loadApprovalKey = () => getPrivateItem(KEY);
export const forgetApprovalKey = () => deleteItem(KEY, PRIVATE);
