import {useEffect,useState} from 'react';
import {useTranslation} from 'react-i18next';
import {localizedAccountName} from './accounting-contracts';

/** What purchase lines add to an invoice line: the account or fixed asset it buys, reverse charge and import VAT. The server decides every amount and checks every choice. */
export const BASE_TREATMENTS=['standard','zero_rated','exempt','out_of_scope'] as const;
export const treatmentsFor=(purchase:boolean):readonly string[]=>purchase?[...BASE_TREATMENTS,'reverse_charge','import']:BASE_TREATMENTS;
/** Treatments with a VAT amount, so with a rate and, on purchases, a recovery. */
export const carriesVat=(treatment:string|null|undefined)=>treatment==='standard'||treatment==='reverse_charge'||treatment==='import';
/** Reverse charge is entered with the standard rate and stored as the VAT the company accounts for itself. */
export const enteredRate=(line:{vat_rate?:string|null;self_vat_rate?:string|null})=>line.self_vat_rate??line.vat_rate??'';

type Option={id:string;code:string;name:string;name_ar:string|null;name_en:string|null;account_type:string};
export type PurchaseOptions={accounts:Option[];asset_categories:Array<{id:string;name_ar:string;name_en:string}>};

export function usePurchaseOptions(enabled:boolean,onUnauthorized:()=>void){
 const[options,setOptions]=useState<PurchaseOptions|null>(null),[failed,setFailed]=useState(false);
 useEffect(()=>{
  if(!enabled)return;let live=true;setFailed(false);
  void fetch('/api/invoices/purchase-accounts').then(async response=>{if(response.status===401){onUnauthorized();return;}if(!response.ok)throw Error();const body=await response.json() as Partial<PurchaseOptions>;if(live)setOptions({accounts:body.accounts??[],asset_categories:body.asset_categories??[]})}).catch(()=>{if(live)setFailed(true)});
  return()=>{live=false};
 },[enabled,onUnauthorized]);
 return{options,failed};
}

export function PurchaseAccountField({options,failed,accountId,categoryId,allowAssets=true,onChange}:{options:PurchaseOptions|null;failed:boolean;accountId:string;categoryId:string;allowAssets?:boolean;onChange:(value:{account_id:string;asset_category_id:string})=>void}){
 const{t,i18n}=useTranslation();
 const value=categoryId?`asset:${categoryId}`:accountId?`account:${accountId}`:'';
 const known=!value||(categoryId?options?.asset_categories.some(x=>x.id===categoryId):options?.accounts.some(x=>x.id===accountId));
 const group=(type:string,label:string)=>{const list=(options?.accounts??[]).filter(x=>x.account_type===type);return list.length>0&&<optgroup label={label}>{list.map(x=><option key={x.id} value={`account:${x.id}`}>{x.code} — {localizedAccountName(x,i18n.language)}</option>)}</optgroup>};
 return <label>{t('purchaseLine.account')}<select value={value} onChange={e=>{const[kind,id='']=e.target.value.split(':');onChange({account_id:kind==='account'?id:'',asset_category_id:kind==='asset'?id:''})}}>
  <option value="">{t('purchaseLine.defaultAccount')}</option>{!known&&<option value={value}>…</option>}
  {group('expense',t('purchaseLine.expenses'))}{group('asset',t('purchaseLine.balances'))}
  {allowAssets&&(options?.asset_categories.length??0)>0&&<optgroup label={t('purchaseLine.assets')}>{options!.asset_categories.map(x=><option key={x.id} value={`asset:${x.id}`}>{i18n.language.startsWith('ar')?x.name_ar:x.name_en}</option>)}</optgroup>}
 </select>{categoryId&&<span className="sales-invoices__hint">{t('purchaseLine.assetHint')}</span>}{failed&&<span role="alert" className="sales-invoices__error">{t('purchaseLine.optionsError')}</span>}</label>;
}
