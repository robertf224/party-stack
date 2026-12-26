// Auto-generated file - do not edit manually

import * as v from "@party-stack/ontology/values";

export type Task = {
    Id: string;
    Subject?: string;
    ActivityDate?: v.date;
    Status: "Not Started" | "In Progress" | "Completed" | "Waiting on someone else" | "Deferred";
    Priority: "High" | "Normal" | "Low";
    OwnerId: string;
    Description?: string;
    IsClosed: boolean;
    CreatedDate: v.timestamp;
    CreatedById: string;
    LastModifiedDate: v.timestamp;
    LastModifiedById: string;
};

export type User = {
    Id: string;
    Username: string;
    Name: string;
    Email: string;
};

export type SalesforceTaskManagerOntologyContext = Record<string, unknown>;
export type ConfirmSalesMeetingParameters = {
    meetingRequestId: string;
    meetingTime: string;
};
export type CreateTaskParameters = {
    WhoId?: string | null;
    WhatId?: string | null;
    Subject?: string | null;
    ActivityDate?: v.date | null;
    Status?: "Not Started" | "In Progress" | "Completed" | "Waiting on someone else" | "Deferred" | null;
    Priority?: "High" | "Normal" | "Low" | null;
    OwnerId?: string | null;
    Description?: string | null;
    CallDurationInSeconds?: v.integer | null;
    CallType?: "Internal" | "Inbound" | "Outbound" | null;
    CallDisposition?: string | null;
    CallObject?: string | null;
    ReminderDateTime?: v.timestamp | null;
    IsReminderSet?: boolean | null;
    IsRecurrence?: boolean | null;
    RecurrenceStartDateOnly?: v.date | null;
    RecurrenceEndDateOnly?: v.date | null;
    RecurrenceTimeZoneSidKey?:
        | "Pacific/Kiritimati"
        | "Pacific/Apia"
        | "Pacific/Fakaofo"
        | "Pacific/Kanton"
        | "Pacific/Tongatapu"
        | "Pacific/Chatham"
        | "Antarctica/McMurdo"
        | "Asia/Anadyr"
        | "Asia/Kamchatka"
        | "Pacific/Auckland"
        | "Pacific/Fiji"
        | "Pacific/Funafuti"
        | "Pacific/Kwajalein"
        | "Pacific/Majuro"
        | "Pacific/Nauru"
        | "Pacific/Tarawa"
        | "Pacific/Wake"
        | "Pacific/Wallis"
        | "Asia/Magadan"
        | "Asia/Sakhalin"
        | "Asia/Srednekolymsk"
        | "Pacific/Bougainville"
        | "Pacific/Efate"
        | "Pacific/Guadalcanal"
        | "Pacific/Kosrae"
        | "Pacific/Norfolk"
        | "Pacific/Noumea"
        | "Pacific/Pohnpei"
        | "Australia/Lord_Howe"
        | "Antarctica/DumontDUrville"
        | "Antarctica/Macquarie"
        | "Asia/Ust-Nera"
        | "Asia/Vladivostok"
        | "Australia/Brisbane"
        | "Australia/Currie"
        | "Australia/Hobart"
        | "Australia/Lindeman"
        | "Australia/Melbourne"
        | "Australia/Sydney"
        | "Pacific/Guam"
        | "Pacific/Port_Moresby"
        | "Pacific/Saipan"
        | "Pacific/Truk"
        | "Australia/Adelaide"
        | "Australia/Broken_Hill"
        | "Australia/Darwin"
        | "Asia/Chita"
        | "Asia/Dili"
        | "Asia/Jayapura"
        | "Asia/Khandyga"
        | "Asia/Seoul"
        | "Asia/Tokyo"
        | "Asia/Yakutsk"
        | "Pacific/Palau"
        | "Australia/Eucla"
        | "Antarctica/Casey"
        | "Asia/Brunei"
        | "Asia/Choibalsan"
        | "Asia/Hong_Kong"
        | "Asia/Irkutsk"
        | "Asia/Kuala_Lumpur"
        | "Asia/Kuching"
        | "Asia/Macau"
        | "Asia/Makassar"
        | "Asia/Manila"
        | "Asia/Shanghai"
        | "Asia/Singapore"
        | "Asia/Taipei"
        | "Asia/Ulaanbaatar"
        | "Australia/Perth"
        | "Antarctica/Davis"
        | "Asia/Bangkok"
        | "Asia/Barnaul"
        | "Asia/Ho_Chi_Minh"
        | "Asia/Hovd"
        | "Asia/Jakarta"
        | "Asia/Krasnoyarsk"
        | "Asia/Novokuznetsk"
        | "Asia/Novosibirsk"
        | "Asia/Phnom_Penh"
        | "Asia/Pontianak"
        | "Asia/Tomsk"
        | "Asia/Vientiane"
        | "Indian/Christmas"
        | "Asia/Yangon"
        | "Indian/Cocos"
        | "Asia/Bishkek"
        | "Asia/Dhaka"
        | "Asia/Omsk"
        | "Asia/Thimphu"
        | "Asia/Urumqi"
        | "Indian/Chagos"
        | "Asia/Kathmandu"
        | "Asia/Colombo"
        | "Asia/Kolkata"
        | "Antarctica/Mawson"
        | "Antarctica/Vostok"
        | "Asia/Almaty"
        | "Asia/Aqtau"
        | "Asia/Aqtobe"
        | "Asia/Ashgabat"
        | "Asia/Atyrau"
        | "Asia/Dushanbe"
        | "Asia/Karachi"
        | "Asia/Oral"
        | "Asia/Qostanay"
        | "Asia/Qyzylorda"
        | "Asia/Samarkand"
        | "Asia/Tashkent"
        | "Asia/Yekaterinburg"
        | "Indian/Kerguelen"
        | "Indian/Maldives"
        | "Asia/Kabul"
        | "Asia/Baku"
        | "Asia/Dubai"
        | "Asia/Muscat"
        | "Asia/Tbilisi"
        | "Asia/Yerevan"
        | "Europe/Astrakhan"
        | "Europe/Samara"
        | "Europe/Saratov"
        | "Europe/Ulyanovsk"
        | "Indian/Mahe"
        | "Indian/Mauritius"
        | "Indian/Reunion"
        | "Africa/Addis_Ababa"
        | "Africa/Asmera"
        | "Africa/Cairo"
        | "Africa/Dar_es_Salaam"
        | "Africa/Djibouti"
        | "Africa/Kampala"
        | "Africa/Mogadishu"
        | "Africa/Nairobi"
        | "Antarctica/Syowa"
        | "Asia/Aden"
        | "Asia/Amman"
        | "Asia/Baghdad"
        | "Asia/Bahrain"
        | "Asia/Beirut"
        | "Asia/Famagusta"
        | "Asia/Gaza"
        | "Asia/Hebron"
        | "Asia/Jerusalem"
        | "Asia/Kuwait"
        | "Asia/Nicosia"
        | "Asia/Qatar"
        | "Asia/Riyadh"
        | "Europe/Athens"
        | "Europe/Bucharest"
        | "Europe/Chisinau"
        | "Europe/Helsinki"
        | "Europe/Istanbul"
        | "Europe/Kirov"
        | "Europe/Kyiv"
        | "Europe/Mariehamn"
        | "Europe/Minsk"
        | "Europe/Moscow"
        | "Europe/Riga"
        | "Europe/Sofia"
        | "Europe/Tallinn"
        | "Europe/Uzhgorod"
        | "Europe/Vilnius"
        | "Europe/Volgograd"
        | "Europe/Zaporozhye"
        | "Indian/Antananarivo"
        | "Indian/Comoro"
        | "Indian/Mayotte"
        | "Africa/Blantyre"
        | "Africa/Bujumbura"
        | "Africa/Ceuta"
        | "Africa/Gaborone"
        | "Africa/Harare"
        | "Africa/Johannesburg"
        | "Africa/Juba"
        | "Africa/Khartoum"
        | "Africa/Kigali"
        | "Africa/Lubumbashi"
        | "Africa/Lusaka"
        | "Africa/Maputo"
        | "Africa/Maseru"
        | "Africa/Mbabane"
        | "Africa/Tripoli"
        | "Africa/Windhoek"
        | "Antarctica/Troll"
        | "Arctic/Longyearbyen"
        | "Europe/Amsterdam"
        | "Europe/Andorra"
        | "Europe/Belgrade"
        | "Europe/Berlin"
        | "Europe/Bratislava"
        | "Europe/Brussels"
        | "Europe/Budapest"
        | "Europe/Busingen"
        | "Europe/Copenhagen"
        | "Europe/Gibraltar"
        | "Europe/Kaliningrad"
        | "Europe/Ljubljana"
        | "Europe/Luxembourg"
        | "Europe/Madrid"
        | "Europe/Malta"
        | "Europe/Monaco"
        | "Europe/Oslo"
        | "Europe/Paris"
        | "Europe/Podgorica"
        | "Europe/Prague"
        | "Europe/Rome"
        | "Europe/San_Marino"
        | "Europe/Sarajevo"
        | "Europe/Skopje"
        | "Europe/Stockholm"
        | "Europe/Tirane"
        | "Europe/Vaduz"
        | "Europe/Vatican"
        | "Europe/Vienna"
        | "Europe/Warsaw"
        | "Europe/Zagreb"
        | "Europe/Zurich"
        | "Africa/Algiers"
        | "Africa/Bangui"
        | "Africa/Brazzaville"
        | "Africa/Casablanca"
        | "Africa/Douala"
        | "Africa/El_Aaiun"
        | "Africa/Kinshasa"
        | "Africa/Lagos"
        | "Africa/Libreville"
        | "Africa/Luanda"
        | "Africa/Malabo"
        | "Africa/Ndjamena"
        | "Africa/Niamey"
        | "Africa/Porto-Novo"
        | "Africa/Tunis"
        | "Atlantic/Canary"
        | "Atlantic/Faroe"
        | "Atlantic/Madeira"
        | "Europe/Dublin"
        | "Europe/Guernsey"
        | "Europe/Isle_of_Man"
        | "Europe/Jersey"
        | "Europe/Lisbon"
        | "Europe/London"
        | "Africa/Abidjan"
        | "Africa/Accra"
        | "Africa/Bamako"
        | "Africa/Banjul"
        | "Africa/Bissau"
        | "Africa/Conakry"
        | "Africa/Dakar"
        | "Africa/Freetown"
        | "Africa/Lome"
        | "Africa/Monrovia"
        | "Africa/Nouakchott"
        | "Africa/Ouagadougou"
        | "Africa/Sao_Tome"
        | "America/Danmarkshavn"
        | "Atlantic/Azores"
        | "Atlantic/Reykjavik"
        | "Atlantic/St_Helena"
        | "GMT"
        | "America/Nuuk"
        | "America/Scoresbysund"
        | "Atlantic/Cape_Verde"
        | "America/Miquelon"
        | "America/Noronha"
        | "Atlantic/South_Georgia"
        | "America/St_Johns"
        | "America/Araguaina"
        | "America/Argentina/Buenos_Aires"
        | "America/Argentina/Catamarca"
        | "America/Argentina/Cordoba"
        | "America/Argentina/Jujuy"
        | "America/Argentina/La_Rioja"
        | "America/Argentina/Mendoza"
        | "America/Argentina/Rio_Gallegos"
        | "America/Argentina/Salta"
        | "America/Argentina/San_Juan"
        | "America/Argentina/San_Luis"
        | "America/Argentina/Tucuman"
        | "America/Argentina/Ushuaia"
        | "America/Asuncion"
        | "America/Bahia"
        | "America/Belem"
        | "America/Cayenne"
        | "America/Fortaleza"
        | "America/Glace_Bay"
        | "America/Goose_Bay"
        | "America/Halifax"
        | "America/Maceio"
        | "America/Moncton"
        | "America/Montevideo"
        | "America/Paramaribo"
        | "America/Punta_Arenas"
        | "America/Recife"
        | "America/Santarem"
        | "America/Santiago"
        | "America/Sao_Paulo"
        | "America/Thule"
        | "Antarctica/Palmer"
        | "Antarctica/Rothera"
        | "Atlantic/Bermuda"
        | "Atlantic/Stanley"
        | "America/Anguilla"
        | "America/Antigua"
        | "America/Aruba"
        | "America/Barbados"
        | "America/Blanc-Sablon"
        | "America/Boa_Vista"
        | "America/Campo_Grande"
        | "America/Caracas"
        | "America/Cuiaba"
        | "America/Curacao"
        | "America/Detroit"
        | "America/Dominica"
        | "America/Grand_Turk"
        | "America/Grenada"
        | "America/Guadeloupe"
        | "America/Guyana"
        | "America/Indiana/Indianapolis"
        | "America/Indiana/Marengo"
        | "America/Indiana/Petersburg"
        | "America/Indiana/Vevay"
        | "America/Indiana/Vincennes"
        | "America/Indiana/Winamac"
        | "America/Iqaluit"
        | "America/Kentucky/Louisville"
        | "America/Kentucky/Monticello"
        | "America/Kralendijk"
        | "America/La_Paz"
        | "America/Lower_Princes"
        | "America/Manaus"
        | "America/Marigot"
        | "America/Martinique"
        | "America/Montreal"
        | "America/Montserrat"
        | "America/Nassau"
        | "America/New_York"
        | "America/Nipigon"
        | "America/Pangnirtung"
        | "America/Port-au-Prince"
        | "America/Port_of_Spain"
        | "America/Porto_Velho"
        | "America/Puerto_Rico"
        | "America/Santo_Domingo"
        | "America/St_Barthelemy"
        | "America/St_Kitts"
        | "America/St_Lucia"
        | "America/St_Thomas"
        | "America/St_Vincent"
        | "America/Thunder_Bay"
        | "America/Toronto"
        | "America/Tortola"
        | "America/Bogota"
        | "America/Cancun"
        | "America/Cayman"
        | "America/Chicago"
        | "America/Coral_Harbour"
        | "America/Eirunepe"
        | "America/Guayaquil"
        | "America/Indiana/Knox"
        | "America/Indiana/Tell_City"
        | "America/Jamaica"
        | "America/Lima"
        | "America/Matamoros"
        | "America/Menominee"
        | "America/North_Dakota/Beulah"
        | "America/North_Dakota/Center"
        | "America/North_Dakota/New_Salem"
        | "America/Ojinaga"
        | "America/Panama"
        | "America/Rainy_River"
        | "America/Rankin_Inlet"
        | "America/Resolute"
        | "America/Rio_Branco"
        | "America/Winnipeg"
        | "Pacific/Easter"
        | "America/Bahia_Banderas"
        | "America/Belize"
        | "America/Boise"
        | "America/Cambridge_Bay"
        | "America/Chihuahua"
        | "America/Costa_Rica"
        | "America/Denver"
        | "America/Edmonton"
        | "America/El_Salvador"
        | "America/Guatemala"
        | "America/Inuvik"
        | "America/Managua"
        | "America/Merida"
        | "America/Mexico_City"
        | "America/Monterrey"
        | "America/Regina"
        | "America/Swift_Current"
        | "America/Tegucigalpa"
        | "America/Yellowknife"
        | "Pacific/Galapagos"
        | "America/Creston"
        | "America/Dawson"
        | "America/Dawson_Creek"
        | "America/Fort_Nelson"
        | "America/Hermosillo"
        | "America/Los_Angeles"
        | "America/Mazatlan"
        | "America/Phoenix"
        | "America/Santa_Isabel"
        | "America/Tijuana"
        | "America/Vancouver"
        | "America/Whitehorse"
        | "America/Anchorage"
        | "America/Juneau"
        | "America/Metlakatla"
        | "America/Nome"
        | "America/Sitka"
        | "America/Yakutat"
        | "Pacific/Pitcairn"
        | "America/Adak"
        | "Pacific/Gambier"
        | "Pacific/Marquesas"
        | "Pacific/Honolulu"
        | "Pacific/Johnston"
        | "Pacific/Rarotonga"
        | "Pacific/Tahiti"
        | "Pacific/Midway"
        | "Pacific/Niue"
        | "Pacific/Pago_Pago"
        | null;
    RecurrenceType?:
        | "RecursDaily"
        | "RecursEveryWeekday"
        | "RecursMonthly"
        | "RecursMonthlyNth"
        | "RecursWeekly"
        | "RecursYearly"
        | "RecursYearlyNth"
        | null;
    RecurrenceInterval?: v.integer | null;
    RecurrenceDayOfWeekMask?: v.integer | null;
    RecurrenceDayOfMonth?: v.integer | null;
    RecurrenceInstance?: "First" | "Second" | "Third" | "Fourth" | "Last" | null;
    RecurrenceMonthOfYear?:
        | "January"
        | "February"
        | "March"
        | "April"
        | "May"
        | "June"
        | "July"
        | "August"
        | "September"
        | "October"
        | "November"
        | "December"
        | null;
    RecurrenceRegeneratedType?:
        | "RecurrenceRegenerateAfterDueDate"
        | "RecurrenceRegenerateAfterToday"
        | "RecurrenceRegenerated"
        | null;
    TaskSubtype?: "Task" | "Email" | "ListEmail" | "Cadence" | "Call" | "LinkedIn" | null;
    Event_Type__c?: "FTX" | "Deployment" | "Customer Demo" | null;
    Customer_POC__c?: string | null;
    Mission__c?: string | null;
};
export type DeleteTaskParameters = {
    recordId: string;
};
export type SalesSfaFlowsCreateSalesLeadParameters = {
    leadRecord?: {
        Id?: string;
        IsDeleted?: boolean;
        MasterRecordId?: string;
        LastName?: string;
        FirstName?: string;
        Salutation?: "Mr." | "Ms." | "Mrs." | "Dr." | "Prof." | "Mx.";
        Name?: string;
        Title?: string;
        Company?: string;
        Street?: string;
        City?: string;
        State?: string;
        PostalCode?: string;
        Country?: string;
        Latitude?: v.double;
        Longitude?: v.double;
        GeocodeAccuracy?:
            | "Address"
            | "NearAddress"
            | "Block"
            | "Street"
            | "ExtendedZip"
            | "Zip"
            | "Neighborhood"
            | "City"
            | "County"
            | "State"
            | "Unknown";
        Phone?: string;
        Email?: string;
        Website?: string;
        PhotoUrl?: string;
        Description?: string;
        LeadSource?:
            | "Advertisement"
            | "Employee Referral"
            | "External Referral"
            | "Partner"
            | "Public Relations"
            | "Seminar - Internal"
            | "Seminar - Partner"
            | "Trade Show"
            | "Web"
            | "Word of mouth"
            | "Other";
        Status?: "New" | "Contacted" | "Nurturing" | "Qualified" | "Unqualified";
        Industry?:
            | "Agriculture"
            | "Apparel"
            | "Banking"
            | "Biotechnology"
            | "Chemicals"
            | "Communications"
            | "Construction"
            | "Consulting"
            | "Education"
            | "Electronics"
            | "Energy"
            | "Engineering"
            | "Entertainment"
            | "Environmental"
            | "Finance"
            | "Food & Beverage"
            | "Government"
            | "Healthcare"
            | "Hospitality"
            | "Insurance"
            | "Machinery"
            | "Manufacturing"
            | "Media"
            | "Not For Profit"
            | "Other"
            | "Recreation"
            | "Retail"
            | "Shipping"
            | "Technology"
            | "Telecommunications"
            | "Transportation"
            | "Utilities";
        Rating?: "Hot" | "Warm" | "Cold";
        AnnualRevenue?: v.double;
        NumberOfEmployees?: v.integer;
        OwnerId?: string;
        HasOptedOutOfEmail?: boolean;
        IsConverted?: boolean;
        ConvertedDate?: v.date;
        ConvertedAccountId?: string;
        ConvertedContactId?: string;
        ConvertedOpportunityId?: string;
        IsUnreadByOwner?: boolean;
        CreatedDate?: v.timestamp;
        CreatedById?: string;
        LastModifiedDate?: v.timestamp;
        LastModifiedById?: string;
        SystemModstamp?: v.timestamp;
        LastActivityDate?: v.date;
        LastViewedDate?: v.timestamp;
        LastReferencedDate?: v.timestamp;
        Jigsaw?: string;
        JigsawContactId?: string;
        EmailBouncedReason?: string;
        EmailBouncedDate?: v.timestamp;
        IndividualId?: string;
        ActionCadenceId?: string;
        ActionCadenceAssigneeId?: string;
        ActionCadenceState?: "Running" | "Complete" | "Initializing" | "Paused" | "Processing" | "Error";
        ScheduledResumeDateTime?: v.timestamp;
        ActiveTrackerCount?: v.integer;
        FirstCallDateTime?: v.timestamp;
        FirstEmailDateTime?: v.timestamp;
        ActivityMetricId?: string;
        ActivityMetricRollupId?: string;
    } | null;
};
export type UpdateTaskParameters = {
    recordId: string;
    WhoId?: string | null;
    WhatId?: string | null;
    Subject?: string | null;
    ActivityDate?: v.date | null;
    Status?: "Not Started" | "In Progress" | "Completed" | "Waiting on someone else" | "Deferred" | null;
    Priority?: "High" | "Normal" | "Low" | null;
    OwnerId?: string | null;
    Description?: string | null;
    CallDurationInSeconds?: v.integer | null;
    CallType?: "Internal" | "Inbound" | "Outbound" | null;
    CallDisposition?: string | null;
    CallObject?: string | null;
    ReminderDateTime?: v.timestamp | null;
    IsReminderSet?: boolean | null;
    RecurrenceStartDateOnly?: v.date | null;
    RecurrenceEndDateOnly?: v.date | null;
    RecurrenceTimeZoneSidKey?:
        | "Pacific/Kiritimati"
        | "Pacific/Apia"
        | "Pacific/Fakaofo"
        | "Pacific/Kanton"
        | "Pacific/Tongatapu"
        | "Pacific/Chatham"
        | "Antarctica/McMurdo"
        | "Asia/Anadyr"
        | "Asia/Kamchatka"
        | "Pacific/Auckland"
        | "Pacific/Fiji"
        | "Pacific/Funafuti"
        | "Pacific/Kwajalein"
        | "Pacific/Majuro"
        | "Pacific/Nauru"
        | "Pacific/Tarawa"
        | "Pacific/Wake"
        | "Pacific/Wallis"
        | "Asia/Magadan"
        | "Asia/Sakhalin"
        | "Asia/Srednekolymsk"
        | "Pacific/Bougainville"
        | "Pacific/Efate"
        | "Pacific/Guadalcanal"
        | "Pacific/Kosrae"
        | "Pacific/Norfolk"
        | "Pacific/Noumea"
        | "Pacific/Pohnpei"
        | "Australia/Lord_Howe"
        | "Antarctica/DumontDUrville"
        | "Antarctica/Macquarie"
        | "Asia/Ust-Nera"
        | "Asia/Vladivostok"
        | "Australia/Brisbane"
        | "Australia/Currie"
        | "Australia/Hobart"
        | "Australia/Lindeman"
        | "Australia/Melbourne"
        | "Australia/Sydney"
        | "Pacific/Guam"
        | "Pacific/Port_Moresby"
        | "Pacific/Saipan"
        | "Pacific/Truk"
        | "Australia/Adelaide"
        | "Australia/Broken_Hill"
        | "Australia/Darwin"
        | "Asia/Chita"
        | "Asia/Dili"
        | "Asia/Jayapura"
        | "Asia/Khandyga"
        | "Asia/Seoul"
        | "Asia/Tokyo"
        | "Asia/Yakutsk"
        | "Pacific/Palau"
        | "Australia/Eucla"
        | "Antarctica/Casey"
        | "Asia/Brunei"
        | "Asia/Choibalsan"
        | "Asia/Hong_Kong"
        | "Asia/Irkutsk"
        | "Asia/Kuala_Lumpur"
        | "Asia/Kuching"
        | "Asia/Macau"
        | "Asia/Makassar"
        | "Asia/Manila"
        | "Asia/Shanghai"
        | "Asia/Singapore"
        | "Asia/Taipei"
        | "Asia/Ulaanbaatar"
        | "Australia/Perth"
        | "Antarctica/Davis"
        | "Asia/Bangkok"
        | "Asia/Barnaul"
        | "Asia/Ho_Chi_Minh"
        | "Asia/Hovd"
        | "Asia/Jakarta"
        | "Asia/Krasnoyarsk"
        | "Asia/Novokuznetsk"
        | "Asia/Novosibirsk"
        | "Asia/Phnom_Penh"
        | "Asia/Pontianak"
        | "Asia/Tomsk"
        | "Asia/Vientiane"
        | "Indian/Christmas"
        | "Asia/Yangon"
        | "Indian/Cocos"
        | "Asia/Bishkek"
        | "Asia/Dhaka"
        | "Asia/Omsk"
        | "Asia/Thimphu"
        | "Asia/Urumqi"
        | "Indian/Chagos"
        | "Asia/Kathmandu"
        | "Asia/Colombo"
        | "Asia/Kolkata"
        | "Antarctica/Mawson"
        | "Antarctica/Vostok"
        | "Asia/Almaty"
        | "Asia/Aqtau"
        | "Asia/Aqtobe"
        | "Asia/Ashgabat"
        | "Asia/Atyrau"
        | "Asia/Dushanbe"
        | "Asia/Karachi"
        | "Asia/Oral"
        | "Asia/Qostanay"
        | "Asia/Qyzylorda"
        | "Asia/Samarkand"
        | "Asia/Tashkent"
        | "Asia/Yekaterinburg"
        | "Indian/Kerguelen"
        | "Indian/Maldives"
        | "Asia/Kabul"
        | "Asia/Baku"
        | "Asia/Dubai"
        | "Asia/Muscat"
        | "Asia/Tbilisi"
        | "Asia/Yerevan"
        | "Europe/Astrakhan"
        | "Europe/Samara"
        | "Europe/Saratov"
        | "Europe/Ulyanovsk"
        | "Indian/Mahe"
        | "Indian/Mauritius"
        | "Indian/Reunion"
        | "Africa/Addis_Ababa"
        | "Africa/Asmera"
        | "Africa/Cairo"
        | "Africa/Dar_es_Salaam"
        | "Africa/Djibouti"
        | "Africa/Kampala"
        | "Africa/Mogadishu"
        | "Africa/Nairobi"
        | "Antarctica/Syowa"
        | "Asia/Aden"
        | "Asia/Amman"
        | "Asia/Baghdad"
        | "Asia/Bahrain"
        | "Asia/Beirut"
        | "Asia/Famagusta"
        | "Asia/Gaza"
        | "Asia/Hebron"
        | "Asia/Jerusalem"
        | "Asia/Kuwait"
        | "Asia/Nicosia"
        | "Asia/Qatar"
        | "Asia/Riyadh"
        | "Europe/Athens"
        | "Europe/Bucharest"
        | "Europe/Chisinau"
        | "Europe/Helsinki"
        | "Europe/Istanbul"
        | "Europe/Kirov"
        | "Europe/Kyiv"
        | "Europe/Mariehamn"
        | "Europe/Minsk"
        | "Europe/Moscow"
        | "Europe/Riga"
        | "Europe/Sofia"
        | "Europe/Tallinn"
        | "Europe/Uzhgorod"
        | "Europe/Vilnius"
        | "Europe/Volgograd"
        | "Europe/Zaporozhye"
        | "Indian/Antananarivo"
        | "Indian/Comoro"
        | "Indian/Mayotte"
        | "Africa/Blantyre"
        | "Africa/Bujumbura"
        | "Africa/Ceuta"
        | "Africa/Gaborone"
        | "Africa/Harare"
        | "Africa/Johannesburg"
        | "Africa/Juba"
        | "Africa/Khartoum"
        | "Africa/Kigali"
        | "Africa/Lubumbashi"
        | "Africa/Lusaka"
        | "Africa/Maputo"
        | "Africa/Maseru"
        | "Africa/Mbabane"
        | "Africa/Tripoli"
        | "Africa/Windhoek"
        | "Antarctica/Troll"
        | "Arctic/Longyearbyen"
        | "Europe/Amsterdam"
        | "Europe/Andorra"
        | "Europe/Belgrade"
        | "Europe/Berlin"
        | "Europe/Bratislava"
        | "Europe/Brussels"
        | "Europe/Budapest"
        | "Europe/Busingen"
        | "Europe/Copenhagen"
        | "Europe/Gibraltar"
        | "Europe/Kaliningrad"
        | "Europe/Ljubljana"
        | "Europe/Luxembourg"
        | "Europe/Madrid"
        | "Europe/Malta"
        | "Europe/Monaco"
        | "Europe/Oslo"
        | "Europe/Paris"
        | "Europe/Podgorica"
        | "Europe/Prague"
        | "Europe/Rome"
        | "Europe/San_Marino"
        | "Europe/Sarajevo"
        | "Europe/Skopje"
        | "Europe/Stockholm"
        | "Europe/Tirane"
        | "Europe/Vaduz"
        | "Europe/Vatican"
        | "Europe/Vienna"
        | "Europe/Warsaw"
        | "Europe/Zagreb"
        | "Europe/Zurich"
        | "Africa/Algiers"
        | "Africa/Bangui"
        | "Africa/Brazzaville"
        | "Africa/Casablanca"
        | "Africa/Douala"
        | "Africa/El_Aaiun"
        | "Africa/Kinshasa"
        | "Africa/Lagos"
        | "Africa/Libreville"
        | "Africa/Luanda"
        | "Africa/Malabo"
        | "Africa/Ndjamena"
        | "Africa/Niamey"
        | "Africa/Porto-Novo"
        | "Africa/Tunis"
        | "Atlantic/Canary"
        | "Atlantic/Faroe"
        | "Atlantic/Madeira"
        | "Europe/Dublin"
        | "Europe/Guernsey"
        | "Europe/Isle_of_Man"
        | "Europe/Jersey"
        | "Europe/Lisbon"
        | "Europe/London"
        | "Africa/Abidjan"
        | "Africa/Accra"
        | "Africa/Bamako"
        | "Africa/Banjul"
        | "Africa/Bissau"
        | "Africa/Conakry"
        | "Africa/Dakar"
        | "Africa/Freetown"
        | "Africa/Lome"
        | "Africa/Monrovia"
        | "Africa/Nouakchott"
        | "Africa/Ouagadougou"
        | "Africa/Sao_Tome"
        | "America/Danmarkshavn"
        | "Atlantic/Azores"
        | "Atlantic/Reykjavik"
        | "Atlantic/St_Helena"
        | "GMT"
        | "America/Nuuk"
        | "America/Scoresbysund"
        | "Atlantic/Cape_Verde"
        | "America/Miquelon"
        | "America/Noronha"
        | "Atlantic/South_Georgia"
        | "America/St_Johns"
        | "America/Araguaina"
        | "America/Argentina/Buenos_Aires"
        | "America/Argentina/Catamarca"
        | "America/Argentina/Cordoba"
        | "America/Argentina/Jujuy"
        | "America/Argentina/La_Rioja"
        | "America/Argentina/Mendoza"
        | "America/Argentina/Rio_Gallegos"
        | "America/Argentina/Salta"
        | "America/Argentina/San_Juan"
        | "America/Argentina/San_Luis"
        | "America/Argentina/Tucuman"
        | "America/Argentina/Ushuaia"
        | "America/Asuncion"
        | "America/Bahia"
        | "America/Belem"
        | "America/Cayenne"
        | "America/Fortaleza"
        | "America/Glace_Bay"
        | "America/Goose_Bay"
        | "America/Halifax"
        | "America/Maceio"
        | "America/Moncton"
        | "America/Montevideo"
        | "America/Paramaribo"
        | "America/Punta_Arenas"
        | "America/Recife"
        | "America/Santarem"
        | "America/Santiago"
        | "America/Sao_Paulo"
        | "America/Thule"
        | "Antarctica/Palmer"
        | "Antarctica/Rothera"
        | "Atlantic/Bermuda"
        | "Atlantic/Stanley"
        | "America/Anguilla"
        | "America/Antigua"
        | "America/Aruba"
        | "America/Barbados"
        | "America/Blanc-Sablon"
        | "America/Boa_Vista"
        | "America/Campo_Grande"
        | "America/Caracas"
        | "America/Cuiaba"
        | "America/Curacao"
        | "America/Detroit"
        | "America/Dominica"
        | "America/Grand_Turk"
        | "America/Grenada"
        | "America/Guadeloupe"
        | "America/Guyana"
        | "America/Indiana/Indianapolis"
        | "America/Indiana/Marengo"
        | "America/Indiana/Petersburg"
        | "America/Indiana/Vevay"
        | "America/Indiana/Vincennes"
        | "America/Indiana/Winamac"
        | "America/Iqaluit"
        | "America/Kentucky/Louisville"
        | "America/Kentucky/Monticello"
        | "America/Kralendijk"
        | "America/La_Paz"
        | "America/Lower_Princes"
        | "America/Manaus"
        | "America/Marigot"
        | "America/Martinique"
        | "America/Montreal"
        | "America/Montserrat"
        | "America/Nassau"
        | "America/New_York"
        | "America/Nipigon"
        | "America/Pangnirtung"
        | "America/Port-au-Prince"
        | "America/Port_of_Spain"
        | "America/Porto_Velho"
        | "America/Puerto_Rico"
        | "America/Santo_Domingo"
        | "America/St_Barthelemy"
        | "America/St_Kitts"
        | "America/St_Lucia"
        | "America/St_Thomas"
        | "America/St_Vincent"
        | "America/Thunder_Bay"
        | "America/Toronto"
        | "America/Tortola"
        | "America/Bogota"
        | "America/Cancun"
        | "America/Cayman"
        | "America/Chicago"
        | "America/Coral_Harbour"
        | "America/Eirunepe"
        | "America/Guayaquil"
        | "America/Indiana/Knox"
        | "America/Indiana/Tell_City"
        | "America/Jamaica"
        | "America/Lima"
        | "America/Matamoros"
        | "America/Menominee"
        | "America/North_Dakota/Beulah"
        | "America/North_Dakota/Center"
        | "America/North_Dakota/New_Salem"
        | "America/Ojinaga"
        | "America/Panama"
        | "America/Rainy_River"
        | "America/Rankin_Inlet"
        | "America/Resolute"
        | "America/Rio_Branco"
        | "America/Winnipeg"
        | "Pacific/Easter"
        | "America/Bahia_Banderas"
        | "America/Belize"
        | "America/Boise"
        | "America/Cambridge_Bay"
        | "America/Chihuahua"
        | "America/Costa_Rica"
        | "America/Denver"
        | "America/Edmonton"
        | "America/El_Salvador"
        | "America/Guatemala"
        | "America/Inuvik"
        | "America/Managua"
        | "America/Merida"
        | "America/Mexico_City"
        | "America/Monterrey"
        | "America/Regina"
        | "America/Swift_Current"
        | "America/Tegucigalpa"
        | "America/Yellowknife"
        | "Pacific/Galapagos"
        | "America/Creston"
        | "America/Dawson"
        | "America/Dawson_Creek"
        | "America/Fort_Nelson"
        | "America/Hermosillo"
        | "America/Los_Angeles"
        | "America/Mazatlan"
        | "America/Phoenix"
        | "America/Santa_Isabel"
        | "America/Tijuana"
        | "America/Vancouver"
        | "America/Whitehorse"
        | "America/Anchorage"
        | "America/Juneau"
        | "America/Metlakatla"
        | "America/Nome"
        | "America/Sitka"
        | "America/Yakutat"
        | "Pacific/Pitcairn"
        | "America/Adak"
        | "Pacific/Gambier"
        | "Pacific/Marquesas"
        | "Pacific/Honolulu"
        | "Pacific/Johnston"
        | "Pacific/Rarotonga"
        | "Pacific/Tahiti"
        | "Pacific/Midway"
        | "Pacific/Niue"
        | "Pacific/Pago_Pago"
        | null;
    RecurrenceType?:
        | "RecursDaily"
        | "RecursEveryWeekday"
        | "RecursMonthly"
        | "RecursMonthlyNth"
        | "RecursWeekly"
        | "RecursYearly"
        | "RecursYearlyNth"
        | null;
    RecurrenceInterval?: v.integer | null;
    RecurrenceDayOfWeekMask?: v.integer | null;
    RecurrenceDayOfMonth?: v.integer | null;
    RecurrenceInstance?: "First" | "Second" | "Third" | "Fourth" | "Last" | null;
    RecurrenceMonthOfYear?:
        | "January"
        | "February"
        | "March"
        | "April"
        | "May"
        | "June"
        | "July"
        | "August"
        | "September"
        | "October"
        | "November"
        | "December"
        | null;
    RecurrenceRegeneratedType?:
        | "RecurrenceRegenerateAfterDueDate"
        | "RecurrenceRegenerateAfterToday"
        | "RecurrenceRegenerated"
        | null;
    Event_Type__c?: "FTX" | "Deployment" | "Customer Demo" | null;
    Customer_POC__c?: string | null;
    Mission__c?: string | null;
};
export type GetAvailableMeetingTimesParameters = {
    meetingOwnerId?: string | undefined;
    attendeeEmailAddresses: Array<string>;
    metadataTargetId?: string | undefined;
    metadataOrchestrationId?: string | undefined;
    startDate?: string | undefined;
    endDate?: string | undefined;
    timeZone?: string | undefined;
    numberOfTimeSlots?: string | undefined;
    limitPerDay?: string | undefined;
    meetingName?: string | undefined;
    meetingDescription?: string | undefined;
};
/** Retrieve the time slots available for booking a sales meeting. */
export type GetAvailableMeetingTimesReturn = {
    /** The list of available time slots for booking a meeting from the Salesforce Inbox user’s calendar. */
    timeSlots?: string;
    /** The epoch time values in milliseconds corresponding to the available time slots. */
    epochTimes?: string;
    /** The ID of the meeting request associated with the group of generated time slots. */
    meetingRequestId?: string;
    /** The error message returned by the Get Available Meeting Times action. */
    outputErrorMessage?: string;
    /** The error code returned by the Get Available Meeting Times action. */
    outputErrorCode?: string;
};
export type SalesforceTaskManagerOntology = {
    context: SalesforceTaskManagerOntologyContext;
    objectTypes: {
        Task: {
            primaryKey: "Id";
            properties: Task;
        };
        User: {
            primaryKey: "Id";
            properties: User;
        };
    };
    linkTypes: {
        Task: {
            CreatedBy: { objectType: "User"; cardinality: "one" };
            LastModifiedBy: { objectType: "User"; cardinality: "one" };
        };
    };
    actionTypes: {
        confirmSalesMeeting: {
            parameters: ConfirmSalesMeetingParameters;
            returnType: void;
        };
        createTask: {
            parameters: CreateTaskParameters;
            returnType: void;
        };
        deleteTask: {
            parameters: DeleteTaskParameters;
            returnType: void;
        };
        sales_sfa_flows__CreateSalesLead: {
            parameters: SalesSfaFlowsCreateSalesLeadParameters;
            returnType: void;
        };
        updateTask: {
            parameters: UpdateTaskParameters;
            returnType: void;
        };
    };
    functions: {
        getAvailableMeetingTimes: {
            parameters: GetAvailableMeetingTimesParameters;
            returnType: GetAvailableMeetingTimesReturn;
        };
    };
};
