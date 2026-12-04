// Inquiry aliases only. Do not rename source-table eligibility statuses.
export function normalizeInquiries(values) {
  const aliases = {
    "Deposit Challange": "Deposit Challenge",
    "Pg Maintenance": "PG Maintenance",
    "Angpao request": "Reload - Ang Pao",
    "Ang Pao": "Reload - Ang Pao",
    "Others": "Unknown",
    "Unclear Inquiries": "Unknown",
    "Unrelated": "Unknown",
    "System problem": "Technical Issue",
    "Sms Promo": "VIP SMS",
    "VIP Upgrade SMS": "VIP SMS",
    "Transition": "Telegram Transition Message",
    "Telegram": "Telegram Transition Message",
    "VVIP COMPLAINT": "Complain",
    "12hour VIP Deposit Boost": "12hour VIP Deposit Booster",
    "12hour VIP Deposit Booster ": "12hour VIP Deposit Booster"
  };
  return [...new Set(values.map(value => Object.hasOwn(aliases, value) ? aliases[value] : value))];
}
