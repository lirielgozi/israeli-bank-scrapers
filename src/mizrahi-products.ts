// Connection-scoped observations. Source product identity and checking binding
// have not been verified; array position is never a persistent product ID.
export interface MizrahiMortgage {
  source: 'mizrahi-mortgage-composition';
  accountBinding: null;
  bankAsOf: null;
  headerTotal: null;
  tracks: Array<{ name: string; balance: number; currency: 'ILS'; actualInterestRatePercent: number | null }>;
}
export interface MizrahiDeposits {
  source: 'mizrahi-deposit-cards';
  accountBinding: null;
  bankAsOf: null;
  total: null;
  totalLabel: string;
  records: Array<{
    accumulated: number;
    valuation: number;
    currency: 'ILS';
    interestRatePercent: number | null;
    firstDepositDate: string | null;
    maturityDate: string | null;
  }>;
}

// Why a component is unavailable. Stable kebab-case codes that never carry a
// value read from the bank. A reason is null exactly when the component reported.
export type MizrahiMenuReason = 'menu-link-missing' | 'menu-link-hidden' | 'menu-link-ambiguous' | 'menu-click-failed';
export type MizrahiFrameReason = 'frames-unreadable' | 'two-frames-matched' | 'read-failed';
export type MizrahiMortgageReason =
  | MizrahiMenuReason
  | MizrahiFrameReason
  | 'mortgage-component-missing'
  | 'mortgage-frame-hidden'
  | 'mortgage-table-missing'
  | 'mortgage-table-hidden'
  | 'mortgage-headers-mismatch'
  | 'mortgage-table-ambiguous'
  | 'mortgage-header-missing'
  | 'mortgage-header-hidden'
  | 'mortgage-headers-ambiguous'
  | 'mortgage-no-rows'
  | 'mortgage-too-many-rows'
  | 'mortgage-row-name-invalid'
  | 'mortgage-row-balance-invalid';
export type MizrahiDepositsReason =
  | MizrahiMenuReason
  | MizrahiFrameReason
  | 'deposits-component-missing'
  | 'deposits-frame-hidden'
  | 'deposits-component-hidden'
  | 'deposits-component-ambiguous'
  | 'deposits-filter-missing'
  | 'deposits-filter-ambiguous'
  | 'deposits-filter-invalid'
  | 'deposits-count-mismatch'
  | 'deposits-no-cards'
  | 'deposits-too-many-cards'
  | 'deposits-amount-invalid';

// Non-mortgage shekel loans, from the bank's own loans page and, per loan, its
// repayment schedule. Every figure is the bank's own, exact or absent. Why a
// list or a schedule is unavailable is a stable code that carries no value.
export type MizrahiLoanScheduleReason =
  | 'budget-exhausted'
  | 'read-failed'
  | 'two-frames-matched'
  | 'schedule-loan-cap'
  | 'schedule-link-missing'
  | 'schedule-loans-page-unavailable'
  | 'schedule-loan-row-missing'
  | 'schedule-popup-preexisting'
  | 'schedule-click-failed'
  | 'schedule-popup-missing'
  | 'schedule-popup-misplaced'
  | 'schedule-popup-url-unexpected'
  | 'schedule-popup-loan-mismatch'
  | 'schedule-popup-unreadable'
  | 'schedule-document-not-ready'
  | 'schedule-title-mismatch'
  | 'schedule-grid-missing'
  | 'schedule-headers-mismatch'
  | 'schedule-unknown-row'
  | 'schedule-no-rows'
  | 'schedule-row-shape-mismatch'
  | 'schedule-row-number-invalid'
  | 'schedule-numbering-gap'
  | 'schedule-row-date-invalid'
  | 'schedule-dates-not-increasing'
  | 'schedule-row-amount-invalid'
  | 'schedule-row-sum-mismatch'
  | 'schedule-balance-increasing'
  | 'schedule-row-after-zero-balance'
  | 'schedule-totals-invalid'
  | 'schedule-totals-changed'
  | 'schedule-last-balance-not-zero'
  | 'schedule-principal-total-mismatch'
  | 'schedule-interest-total-mismatch'
  | 'schedule-payments-total-mismatch'
  | 'schedule-paging-failed'
  | 'schedule-too-many-pages';
export interface MizrahiLoanPayment {
  number: number;
  date: string;
  principal: number;
  interest: number;
  total: number;
  principalBalance: number;
}
// A schedule is whole or absent: an unavailable schedule carries no payments.
export type MizrahiLoanSchedule =
  | {
      status: 'reported';
      reason: null;
      payments: MizrahiLoanPayment[];
      totalPrincipal: number;
      totalInterest: number;
      totalPayments: number;
    }
  | { status: 'unavailable'; reason: MizrahiLoanScheduleReason };
export interface MizrahiLoan {
  loanNumber: string;
  type: string;
  purpose: string | null;
  valueDate: string;
  endDate: string;
  totalRatePercent: number;
  baseRateName: string | null;
  linkage: string | null;
  originalAmount: number;
  revaluedBalance: number;
  currency: 'ILS';
  schedule: MizrahiLoanSchedule;
}
export type MizrahiLoansReason =
  | 'budget-exhausted'
  | 'read-failed'
  | 'two-frames-matched'
  | 'loans-origin-unexpected'
  // The two below came from loading the loans address directly. The loans page
  // is now opened through the side menu and they are no longer produced. They
  // stay so that results stored before still type-check.
  | 'loans-navigation-failed'
  | 'loans-navigation-rejected'
  | 'loans-navigation-redirected'
  | 'loans-site-unavailable'
  | 'loans-section-link-missing'
  | 'loans-section-link-hidden'
  | 'loans-section-link-ambiguous'
  | 'loans-menu-link-missing'
  | 'loans-menu-link-hidden'
  | 'loans-menu-link-ambiguous'
  | 'loans-menu-click-failed'
  | 'loans-menu-not-navigated'
  | 'loans-document-stale'
  | 'loans-document-unidentified'
  | 'loans-leave-link-missing'
  | 'loans-leave-link-hidden'
  | 'loans-leave-link-ambiguous'
  | 'loans-frame-missing'
  | 'loans-frame-foreign-origin'
  | 'loans-document-not-ready'
  | 'loans-title-mismatch'
  | 'loans-heading-mismatch'
  | 'loans-grid-missing'
  | 'loans-table-missing'
  | 'loans-grid-paged'
  | 'loans-headers-mismatch'
  | 'loans-header-visibility-mismatch'
  | 'loans-unknown-row'
  | 'loans-too-many-rows'
  | 'loans-row-shape-mismatch'
  | 'loans-row-number-invalid'
  | 'loans-row-text-invalid'
  | 'loans-row-date-invalid'
  | 'loans-row-date-mismatch'
  | 'loans-row-dates-inconsistent'
  | 'loans-row-rate-invalid'
  | 'loans-row-rate-mismatch'
  | 'loans-row-amount-invalid'
  | 'loans-duplicate-number'
  | 'loans-total-caption-mismatch'
  | 'loans-total-invalid'
  | 'loans-as-of-caption-mismatch'
  | 'loans-as-of-invalid'
  | 'loans-total-mismatch'
  | 'loans-empty-unverified';
// `loans: []` with status 'reported' is the bank's own statement of no shekel
// loans (an empty grid AND a stated total of exactly zero), never a failed read.
export type MizrahiLoans =
  | {
      source: 'mizrahi-shekel-loans';
      status: 'reported';
      reason: null;
      accountBinding: null;
      bankAsOf: string;
      total: number;
      totalLabel: 'סך יתרה משוערכת';
      loans: MizrahiLoan[];
    }
  | { source: 'mizrahi-shekel-loans'; status: 'unavailable'; reason: MizrahiLoansReason };
export interface MizrahiProducts {
  scope: 'connection';
  // Unchanged: the observation, or null when the component is unavailable.
  mortgage: MizrahiMortgage | null;
  mortgageReason: MizrahiMortgageReason | null;
  deposits: MizrahiDeposits | null;
  depositsReason: MizrahiDepositsReason | null;
  loans: MizrahiLoans;
}
