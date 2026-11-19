// ui.js: Reloj (ex Pomodoro) (ADHD-friendly)
// Migrado de main.js a herramienta independiente.
//
// NUEVO: la ciudad usada por la pestaña Clima ya no está hardcodeada a
// Medellín: se lee de Reloj/pomodoro_config.json (weather_city_name,
// weather_lat, weather_lon), editable desde Settings > Reloj. Si esos campos
// no existen todavía en el config guardado, se usan los mismos valores de
// siempre como fallback. _saveConfig() ahora también escribe esos tres
// campos de vuelta, para no perderlos cuando el usuario cambia duraciones
// desde la propia herramienta (que reescribe el mismo archivo).

(function () {

const { listen } = window.__TAURI__.event;

// ════════════════════════════════════════════════════════════
//  LISTA COMPLETA DE ZONAS HORARIAS (todos los países/ciudades)
// ════════════════════════════════════════════════════════════
const TZ_DATA = [
    // África
    ["África / Abiyán (Costa de Marfil)",  "Africa/Abidjan"],
    ["África / Accra (Ghana)",              "Africa/Accra"],
    ["África / Addis Abeba (Etiopía)",      "Africa/Addis_Ababa"],
    ["África / Argel (Argelia)",            "Africa/Algiers"],
    ["África / Asmara (Eritrea)",           "Africa/Asmara"],
    ["África / Bamako (Mali)",              "Africa/Bamako"],
    ["África / Bangui (R. Centroafricana)", "Africa/Bangui"],
    ["África / Banjul (Gambia)",            "Africa/Banjul"],
    ["África / Bisáu (Guinea-Bisáu)",       "Africa/Bissau"],
    ["África / Blantyre (Malaui)",          "Africa/Blantyre"],
    ["África / Brazzaville (Congo)",        "Africa/Brazzaville"],
    ["África / Bujumbura (Burundi)",        "Africa/Bujumbura"],
    ["África / El Cairo (Egipto)",          "Africa/Cairo"],
    ["África / Casablanca (Marruecos)",     "Africa/Casablanca"],
    ["África / Conakri (Guinea)",           "Africa/Conakry"],
    ["África / Dakar (Senegal)",            "Africa/Dakar"],
    ["África / Dar es Salaam (Tanzania)",   "Africa/Dar_es_Salaam"],
    ["África / Yibuti (Yibuti)",            "Africa/Djibouti"],
    ["África / Douala (Camerún)",           "Africa/Douala"],
    ["África / El Aaiún (Sahara Occ.)",     "Africa/El_Aaiun"],
    ["África / Freetown (Sierra Leona)",    "Africa/Freetown"],
    ["África / Gaborone (Botsuana)",        "Africa/Gaborone"],
    ["África / Harare (Zimbabue)",          "Africa/Harare"],
    ["África / Johannesburgo (S. África)",  "Africa/Johannesburg"],
    ["África / Juba (Sudán del Sur)",       "Africa/Juba"],
    ["África / Kampala (Uganda)",           "Africa/Kampala"],
    ["África / Jartum (Sudán)",             "Africa/Khartoum"],
    ["África / Kigali (Ruanda)",            "Africa/Kigali"],
    ["África / Kinshasa (RD Congo)",        "Africa/Kinshasa"],
    ["África / Lagos (Nigeria)",            "Africa/Lagos"],
    ["África / Libreville (Gabón)",         "Africa/Libreville"],
    ["África / Lomé (Togo)",                "Africa/Lome"],
    ["África / Luanda (Angola)",            "Africa/Luanda"],
    ["África / Lubumbashi (RD Congo)",      "Africa/Lubumbashi"],
    ["África / Lusaka (Zambia)",            "Africa/Lusaka"],
    ["África / Malabo (Guinea Ecuatorial)", "Africa/Malabo"],
    ["África / Maputo (Mozambique)",        "Africa/Maputo"],
    ["África / Maseru (Lesoto)",            "Africa/Maseru"],
    ["África / Mbabane (Suazilandia)",      "Africa/Mbabane"],
    ["África / Mogadiscio (Somalia)",       "Africa/Mogadishu"],
    ["África / Monrovia (Liberia)",         "Africa/Monrovia"],
    ["África / Nairobi (Kenia)",            "Africa/Nairobi"],
    ["África / Niamey (Níger)",             "Africa/Niamey"],
    ["África / Nuakchot (Mauritania)",      "Africa/Nouakchott"],
    ["África / Ouagadougou (Burkina Faso)", "Africa/Ouagadougou"],
    ["África / Porto-Novo (Benín)",         "Africa/Porto-Novo"],
    ["África / Santo Tomé",                 "Africa/Sao_Tome"],
    ["África / Trípoli (Libia)",            "Africa/Tripoli"],
    ["África / Túnez (Túnez)",              "Africa/Tunis"],
    ["África / Windhoek (Namibia)",         "Africa/Windhoek"],
    // América
    ["América / Adak (Alaska extremo)",     "America/Adak"],
    ["América / Anchorage (Alaska)",        "America/Anchorage"],
    ["América / Anguila",                   "America/Anguilla"],
    ["América / Antigua y Barbuda",         "America/Antigua"],
    ["América / Araguaína (Brasil)",        "America/Araguaina"],
    ["América / Buenos Aires (Argentina)",  "America/Argentina/Buenos_Aires"],
    ["América / Catamarca (Argentina)",     "America/Argentina/Catamarca"],
    ["América / Córdoba (Argentina)",       "America/Argentina/Cordoba"],
    ["América / Jujuy (Argentina)",         "America/Argentina/Jujuy"],
    ["América / La Rioja (Argentina)",      "America/Argentina/La_Rioja"],
    ["América / Mendoza (Argentina)",       "America/Argentina/Mendoza"],
    ["América / Río Gallegos (Argentina)",  "America/Argentina/Rio_Gallegos"],
    ["América / Salta (Argentina)",         "America/Argentina/Salta"],
    ["América / San Juan (Argentina)",      "America/Argentina/San_Juan"],
    ["América / San Luis (Argentina)",      "America/Argentina/San_Luis"],
    ["América / Tucumán (Argentina)",       "America/Argentina/Tucuman"],
    ["América / Ushuaia (Argentina)",       "America/Argentina/Ushuaia"],
    ["América / Aruba",                     "America/Aruba"],
    ["América / Asunción (Paraguay)",       "America/Asuncion"],
    ["América / Atikokan (Ontario)",        "America/Atikokan"],
    ["América / Bahía (Brasil)",            "America/Bahia"],
    ["América / Bahía Banderas (México)",   "America/Bahia_Banderas"],
    ["América / Barbados",                  "America/Barbados"],
    ["América / Belém (Brasil)",            "America/Belem"],
    ["América / Belice",                    "America/Belize"],
    ["América / Blanc-Sablon (Canadá)",     "America/Blanc-Sablon"],
    ["América / Boa Vista (Brasil)",        "America/Boa_Vista"],
    ["América / Bogotá (Colombia)",         "America/Bogota"],
    ["América / Boise (Idaho, EEUU)",       "America/Boise"],
    ["América / Cambridge Bay (Canadá)",    "America/Cambridge_Bay"],
    ["América / Campo Grande (Brasil)",     "America/Campo_Grande"],
    ["América / Cancún (México)",           "America/Cancun"],
    ["América / Caracas (Venezuela)",       "America/Caracas"],
    ["América / Cayenne (Guayana Fr.)",     "America/Cayenne"],
    ["América / Islas Caimán",              "America/Cayman"],
    ["América / Chicago (EEUU)",            "America/Chicago"],
    ["América / Chihuahua (México)",        "America/Chihuahua"],
    ["América / Ciudad de México",          "America/Mexico_City"],
    ["América / Costa Rica",                "America/Costa_Rica"],
    ["América / Creston (Canadá)",          "America/Creston"],
    ["América / Cuiabá (Brasil)",           "America/Cuiaba"],
    ["América / Curaçao",                   "America/Curacao"],
    ["América / Danmarkshavn (Groenlandia)","America/Danmarkshavn"],
    ["América / Dawson (Canadá)",           "America/Dawson"],
    ["América / Dawson Creek (Canadá)",     "America/Dawson_Creek"],
    ["América / Denver (EEUU)",             "America/Denver"],
    ["América / Detroit (EEUU)",            "America/Detroit"],
    ["América / Dominica",                  "America/Dominica"],
    ["América / Edmonton (Canadá)",         "America/Edmonton"],
    ["América / Eirunepé (Brasil)",         "America/Eirunepe"],
    ["América / El Salvador",               "America/El_Salvador"],
    ["América / Fortaleza (Brasil)",        "America/Fortaleza"],
    ["América / Glace Bay (Canadá)",        "America/Glace_Bay"],
    ["América / Godthab / Nuuk (Groenl.)", "America/Godthab"],
    ["América / Goose Bay (Canadá)",        "America/Goose_Bay"],
    ["América / Grand Turk",                "America/Grand_Turk"],
    ["América / Granada",                   "America/Grenada"],
    ["América / Guadalupe",                 "America/Guadeloupe"],
    ["América / Guatemala",                 "America/Guatemala"],
    ["América / Guayaquil (Ecuador)",       "America/Guayaquil"],
    ["América / Guyana",                    "America/Guyana"],
    ["América / Halifax (Canadá)",          "America/Halifax"],
    ["América / La Habana (Cuba)",          "America/Havana"],
    ["América / Hermosillo (México)",       "America/Hermosillo"],
    ["América / Indianápolis (EEUU)",       "America/Indiana/Indianapolis"],
    ["América / Knox, Indiana (EEUU)",      "America/Indiana/Knox"],
    ["América / Marengo, Indiana (EEUU)",   "America/Indiana/Marengo"],
    ["América / Petersburg, Indiana",       "America/Indiana/Petersburg"],
    ["América / Tell City, Indiana",        "America/Indiana/Tell_City"],
    ["América / Vevay, Indiana",            "America/Indiana/Vevay"],
    ["América / Vincennes, Indiana",        "America/Indiana/Vincennes"],
    ["América / Winamac, Indiana",          "America/Indiana/Winamac"],
    ["América / Inuvik (Canadá)",           "America/Inuvik"],
    ["América / Iqaluit (Canadá)",          "America/Iqaluit"],
    ["América / Jamaica",                   "America/Jamaica"],
    ["América / Juneau (Alaska)",           "America/Juneau"],
    ["América / Louisville (Kentucky)",     "America/Kentucky/Louisville"],
    ["América / Monticello, Kentucky",      "America/Kentucky/Monticello"],
    ["América / Kralendijk (Bonaire)",      "America/Kralendijk"],
    ["América / La Paz (Bolivia)",          "America/La_Paz"],
    ["América / Lima (Perú)",               "America/Lima"],
    ["América / Los Ángeles (EEUU)",        "America/Los_Angeles"],
    ["América / Lower Princes (Sint M.)",   "America/Lower_Princes"],
    ["América / Maceió (Brasil)",           "America/Maceio"],
    ["América / Managua (Nicaragua)",       "America/Managua"],
    ["América / Manaus (Brasil)",           "America/Manaus"],
    ["América / Marigot (San Martín Fr.)",  "America/Marigot"],
    ["América / Martinica",                 "America/Martinique"],
    ["América / Matamoros (México)",        "America/Matamoros"],
    ["América / Mazatlán (México)",         "America/Mazatlan"],
    ["América / Menominee (EEUU)",          "America/Menominee"],
    ["América / Mérida (México)",           "America/Merida"],
    ["América / Metlakatla (Alaska)",       "America/Metlakatla"],
    ["América / Miami / Nueva York (EEUU)", "America/New_York"],
    ["América / Miquelon (S. Pedro y M.)",  "America/Miquelon"],
    ["América / Moncton (Canadá)",          "America/Moncton"],
    ["América / Monterrey (México)",        "America/Monterrey"],
    ["América / Montevideo (Uruguay)",      "America/Montevideo"],
    ["América / Montserrat",                "America/Montserrat"],
    ["América / Nassau (Bahamas)",          "America/Nassau"],
    ["América / Nipigon (Canadá)",          "America/Nipigon"],
    ["América / Nome (Alaska)",             "America/Nome"],
    ["América / Noronha (Brasil)",          "America/Noronha"],
    ["América / Ojinaga (México)",          "America/Ojinaga"],
    ["América / Panamá",                    "America/Panama"],
    ["América / Pangnirtung (Canadá)",      "America/Pangnirtung"],
    ["América / Paramaribo (Surinam)",      "America/Paramaribo"],
    ["América / Phoenix (Arizona, EEUU)",   "America/Phoenix"],
    ["América / Port-au-Prince (Haití)",    "America/Port-au-Prince"],
    ["América / Port of Spain (T. y T.)",   "America/Port_of_Spain"],
    ["América / Porto Velho (Brasil)",      "America/Porto_Velho"],
    ["América / Puerto Rico",               "America/Puerto_Rico"],
    ["América / Punta Arenas (Chile)",      "America/Punta_Arenas"],
    ["América / Rainy River (Canadá)",      "America/Rainy_River"],
    ["América / Rankin Inlet (Canadá)",     "America/Rankin_Inlet"],
    ["América / Recife (Brasil)",           "America/Recife"],
    ["América / Regina (Canadá)",           "America/Regina"],
    ["América / Resolute (Canadá)",         "America/Resolute"],
    ["América / Río Branco (Brasil)",       "America/Rio_Branco"],
    ["América / Santa Isabel (México)",     "America/Santa_Isabel"],
    ["América / Santarém (Brasil)",         "America/Santarem"],
    ["América / Santiago (Chile)",          "America/Santiago"],
    ["América / Santo Domingo (R. Dom.)",   "America/Santo_Domingo"],
    ["América / São Paulo (Brasil)",        "America/Sao_Paulo"],
    ["América / Scoresbysund (Groenl.)",    "America/Scoresbysund"],
    ["América / Sitka (Alaska)",            "America/Sitka"],
    ["América / Sint Maarten",              "America/St_Barthelemy"],
    ["América / San Cristóbal y Nieves",    "America/St_Kitts"],
    ["América / Santa Lucía",               "America/St_Lucia"],
    ["América / San Pedro (EE.UU.)",        "America/St_Thomas"],
    ["América / San Vicente y Granadinas",  "America/St_Vincent"],
    ["América / Swift Current (Canadá)",    "America/Swift_Current"],
    ["América / Tegucigalpa (Honduras)",    "America/Tegucigalpa"],
    ["América / Thule (Groenlandia)",       "America/Thule"],
    ["América / Thunder Bay (Canadá)",      "America/Thunder_Bay"],
    ["América / Tijuana (México)",          "America/Tijuana"],
    ["América / Toronto (Canadá)",          "America/Toronto"],
    ["América / Tortola (Islas Vírgenes)",  "America/Tortola"],
    ["América / Vancouver (Canadá)",        "America/Vancouver"],
    ["América / Whitehorse (Canadá)",       "America/Whitehorse"],
    ["América / Winnipeg (Canadá)",         "America/Winnipeg"],
    ["América / Yakutat (Alaska)",          "America/Yakutat"],
    ["América / Yellowknife (Canadá)",      "America/Yellowknife"],
    // Antártida
    ["Antártida / Casey",                   "Antarctica/Casey"],
    ["Antártida / Davis",                   "Antarctica/Davis"],
    ["Antártida / DumontDUrville",          "Antarctica/DumontDUrville"],
    ["Antártida / Macquarie",               "Antarctica/Macquarie"],
    ["Antártida / Mawson",                  "Antarctica/Mawson"],
    ["Antártida / McMurdo",                 "Antarctica/McMurdo"],
    ["Antártida / Palmer",                  "Antarctica/Palmer"],
    ["Antártida / Rothera",                 "Antarctica/Rothera"],
    ["Antártida / Siowa",                   "Antarctica/Syowa"],
    ["Antártida / Troll",                   "Antarctica/Troll"],
    ["Antártida / Vostok",                  "Antarctica/Vostok"],
    // Ártico
    ["Ártico / Longyearbyen (Svalbard)",    "Arctic/Longyearbyen"],
    // Asia
    ["Asia / Adén (Yemen)",                 "Asia/Aden"],
    ["Asia / Almaty (Kazajistán)",          "Asia/Almaty"],
    ["Asia / Ammán (Jordania)",             "Asia/Amman"],
    ["Asia / Anadyr (Rusia)",               "Asia/Anadyr"],
    ["Asia / Aqtau (Kazajistán)",           "Asia/Aqtau"],
    ["Asia / Aqtobe (Kazajistán)",          "Asia/Aqtobe"],
    ["Asia / Ashgabat (Turkmenistán)",      "Asia/Ashgabat"],
    ["Asia / Atyrau (Kazajistán)",          "Asia/Atyrau"],
    ["Asia / Bagdad (Irak)",                "Asia/Baghdad"],
    ["Asia / Baréin",                       "Asia/Bahrain"],
    ["Asia / Bakú (Azerbaiyán)",            "Asia/Baku"],
    ["Asia / Bangkok (Tailandia)",          "Asia/Bangkok"],
    ["Asia / Barnaul (Rusia)",              "Asia/Barnaul"],
    ["Asia / Beirut (Líbano)",              "Asia/Beirut"],
    ["Asia / Biskek (Kirguistán)",          "Asia/Bishkek"],
    ["Asia / Brunéi",                       "Asia/Brunei"],
    ["Asia / Calcuta / Nueva Delhi (India)","Asia/Kolkata"],
    ["Asia / Chita (Rusia)",                "Asia/Chita"],
    ["Asia / Choibalsan (Mongolia)",        "Asia/Choibalsan"],
    ["Asia / Colombo (Sri Lanka)",          "Asia/Colombo"],
    ["Asia / Damasco (Siria)",              "Asia/Damascus"],
    ["Asia / Dacca (Bangladés)",            "Asia/Dhaka"],
    ["Asia / Dili (Timor Oriental)",        "Asia/Dili"],
    ["Asia / Dubái (EAU)",                  "Asia/Dubai"],
    ["Asia / Dushanbé (Tayikistán)",        "Asia/Dushanbe"],
    ["Asia / Famagusta (Chipre)",           "Asia/Famagusta"],
    ["Asia / Gaza (Palestina)",             "Asia/Gaza"],
    ["Asia / Hebrón (Palestina)",           "Asia/Hebron"],
    ["Asia / Ho Chi Minh (Vietnam)",        "Asia/Ho_Chi_Minh"],
    ["Asia / Hong Kong",                    "Asia/Hong_Kong"],
    ["Asia / Hovd (Mongolia)",              "Asia/Hovd"],
    ["Asia / Irkutsk (Rusia)",              "Asia/Irkutsk"],
    ["Asia / Yakarta (Indonesia)",          "Asia/Jakarta"],
    ["Asia / Jayapura (Indonesia)",         "Asia/Jayapura"],
    ["Asia / Jerusalén (Israel)",           "Asia/Jerusalem"],
    ["Asia / Kabul (Afganistán)",           "Asia/Kabul"],
    ["Asia / Kamchatka (Rusia)",            "Asia/Kamchatka"],
    ["Asia / Karachi (Pakistán)",           "Asia/Karachi"],
    ["Asia / Katmandú (Nepal)",             "Asia/Kathmandu"],
    ["Asia / Khandyga (Rusia)",             "Asia/Khandyga"],
    ["Asia / Krasnoyarsk (Rusia)",          "Asia/Krasnoyarsk"],
    ["Asia / Kuala Lumpur (Malasia)",       "Asia/Kuala_Lumpur"],
    ["Asia / Kuching (Malasia)",            "Asia/Kuching"],
    ["Asia / Kuwait",                       "Asia/Kuwait"],
    ["Asia / Macao (China)",                "Asia/Macau"],
    ["Asia / Magadán (Rusia)",              "Asia/Magadan"],
    ["Asia / Makassar (Indonesia)",         "Asia/Makassar"],
    ["Asia / Manila (Filipinas)",           "Asia/Manila"],
    ["Asia / Mascate (Omán)",               "Asia/Muscat"],
    ["Asia / Nicosia (Chipre)",             "Asia/Nicosia"],
    ["Asia / Novokuznetsk (Rusia)",         "Asia/Novokuznetsk"],
    ["Asia / Novosibirsk (Rusia)",          "Asia/Novosibirsk"],
    ["Asia / Omsk (Rusia)",                 "Asia/Omsk"],
    ["Asia / Oral (Kazajistán)",            "Asia/Oral"],
    ["Asia / Phnom Penh (Camboya)",         "Asia/Phnom_Penh"],
    ["Asia / Pontianak (Indonesia)",        "Asia/Pontianak"],
    ["Asia / Pyongyang (Corea del Norte)",  "Asia/Pyongyang"],
    ["Asia / Qatar",                        "Asia/Qatar"],
    ["Asia / Qostanay (Kazajistán)",        "Asia/Qostanay"],
    ["Asia / Qyzylorda (Kazajistán)",       "Asia/Qyzylorda"],
    ["Asia / Riad (Arabia Saudita)",        "Asia/Riyadh"],
    ["Asia / Sajalín (Rusia)",              "Asia/Sakhalin"],
    ["Asia / Samarcanda (Uzbekistán)",      "Asia/Samarkand"],
    ["Asia / Seúl (Corea del Sur)",         "Asia/Seoul"],
    ["Asia / Shanghái (China)",             "Asia/Shanghai"],
    ["Asia / Singapur",                     "Asia/Singapore"],
    ["Asia / Srednekolymsk (Rusia)",        "Asia/Srednekolymsk"],
    ["Asia / Taipéi (Taiwán)",              "Asia/Taipei"],
    ["Asia / Taskent (Uzbekistán)",         "Asia/Tashkent"],
    ["Asia / Tbilisi (Georgia)",            "Asia/Tbilisi"],
    ["Asia / Teherán (Irán)",               "Asia/Tehran"],
    ["Asia / Timor-Leste",                  "Asia/Dili"],
    ["Asia / Tokio (Japón)",                "Asia/Tokyo"],
    ["Asia / Tomsk (Rusia)",                "Asia/Tomsk"],
    ["Asia / Ulán Bator (Mongolia)",        "Asia/Ulaanbaatar"],
    ["Asia / Urumqi (China)",               "Asia/Urumqi"],
    ["Asia / Ust-Nera (Rusia)",             "Asia/Ust-Nera"],
    ["Asia / Vientián (Laos)",              "Asia/Vientiane"],
    ["Asia / Vladivostok (Rusia)",          "Asia/Vladivostok"],
    ["Asia / Yakutsk (Rusia)",              "Asia/Yakutsk"],
    ["Asia / Yangón (Myanmar)",             "Asia/Yangon"],
    ["Asia / Ekaterimburgo (Rusia)",        "Asia/Yekaterinburg"],
    ["Asia / Ereván (Armenia)",             "Asia/Yerevan"],
    // Atlántico
    ["Atlántico / Azores (Portugal)",       "Atlantic/Azores"],
    ["Atlántico / Bermudas",                "Atlantic/Bermuda"],
    ["Atlántico / Islas Canarias (España)", "Atlantic/Canary"],
    ["Atlántico / Cabo Verde",              "Atlantic/Cape_Verde"],
    ["Atlántico / Islas Feroe",             "Atlantic/Faroe"],
    ["Atlántico / Madeira (Portugal)",      "Atlantic/Madeira"],
    ["Atlántico / Reikiavik (Islandia)",    "Atlantic/Reykjavik"],
    ["Atlántico / Santa Elena",             "Atlantic/St_Helena"],
    ["Atlántico / Stanley (Malvinas)",      "Atlantic/Stanley"],
    // Europa
    ["Europa / Ámsterdam (Países Bajos)",   "Europe/Amsterdam"],
    ["Europa / Andorra",                    "Europe/Andorra"],
    ["Europa / Astracán (Rusia)",           "Europe/Astrakhan"],
    ["Europa / Atenas (Grecia)",            "Europe/Athens"],
    ["Europa / Belgrado (Serbia)",          "Europe/Belgrade"],
    ["Europa / Berlín (Alemania)",          "Europe/Berlin"],
    ["Europa / Bratislava (Eslovaquia)",    "Europe/Bratislava"],
    ["Europa / Bruselas (Bélgica)",         "Europe/Brussels"],
    ["Europa / Bucarest (Rumania)",         "Europe/Bucharest"],
    ["Europa / Budapest (Hungría)",         "Europe/Budapest"],
    ["Europa / Busingen (Alemania)",        "Europe/Busingen"],
    ["Europa / Chisinau (Moldavia)",        "Europe/Chisinau"],
    ["Europa / Copenhague (Dinamarca)",     "Europe/Copenhagen"],
    ["Europa / Dublín (Irlanda)",           "Europe/Dublin"],
    ["Europa / Gibraltar",                  "Europe/Gibraltar"],
    ["Europa / Guernsey",                   "Europe/Guernsey"],
    ["Europa / Helsinki (Finlandia)",       "Europe/Helsinki"],
    ["Europa / Isla de Man",                "Europe/Isle_of_Man"],
    ["Europa / Estambul (Turquía)",         "Europe/Istanbul"],
    ["Europa / Jersey",                     "Europe/Jersey"],
    ["Europa / Kaliningrado (Rusia)",       "Europe/Kaliningrad"],
    ["Europa / Kiev (Ucrania)",             "Europe/Kiev"],
    ["Europa / Kirov (Rusia)",              "Europe/Kirov"],
    ["Europa / Lisboa (Portugal)",          "Europe/Lisbon"],
    ["Europa / Ljubljana (Eslovenia)",      "Europe/Ljubljana"],
    ["Europa / Londres (Reino Unido)",      "Europe/London"],
    ["Europa / Luxemburgo",                 "Europe/Luxembourg"],
    ["Europa / Madrid (España)",            "Europe/Madrid"],
    ["Europa / Malta",                      "Europe/Malta"],
    ["Europa / Mariehamn (Finlandia)",      "Europe/Mariehamn"],
    ["Europa / Minsk (Bielorrusia)",        "Europe/Minsk"],
    ["Europa / Mónaco",                     "Europe/Monaco"],
    ["Europa / Moscú (Rusia)",              "Europe/Moscow"],
    ["Europa / Nicosia (Chipre)",           "Asia/Nicosia"],
    ["Europa / Oslo (Noruega)",             "Europe/Oslo"],
    ["Europa / París (Francia)",            "Europe/Paris"],
    ["Europa / Podgorica (Montenegro)",     "Europe/Podgorica"],
    ["Europa / Praga (República Checa)",    "Europe/Prague"],
    ["Europa / Riga (Letonia)",             "Europe/Riga"],
    ["Europa / Roma (Italia)",              "Europe/Rome"],
    ["Europa / Samara (Rusia)",             "Europe/Samara"],
    ["Europa / San Marino",                 "Europe/San_Marino"],
    ["Europa / Sarajevo (Bosnia)",          "Europe/Sarajevo"],
    ["Europa / Sarátov (Rusia)",            "Europe/Saratov"],
    ["Europa / Simferópol (Ucrania/Rusia)", "Europe/Simferopol"],
    ["Europa / Skopie (Macedonia del N.)",  "Europe/Skopje"],
    ["Europa / Sofía (Bulgaria)",           "Europe/Sofia"],
    ["Europa / Estocolmo (Suecia)",         "Europe/Stockholm"],
    ["Europa / Tallin (Estonia)",           "Europe/Tallinn"],
    ["Europa / Tirana (Albania)",           "Europe/Tirane"],
    ["Europa / Ulyanvosk (Rusia)",          "Europe/Ulyanovsk"],
    ["Europa / Uzhgorod (Ucrania)",         "Europe/Uzhgorod"],
    ["Europa / Vaduz (Liechtenstein)",      "Europe/Vaduz"],
    ["Europa / Ciudad del Vaticano",        "Europe/Vatican"],
    ["Europa / Viena (Austria)",            "Europe/Vienna"],
    ["Europa / Vilna (Lituania)",           "Europe/Vilnius"],
    ["Europa / Volgogrado (Rusia)",         "Europe/Volgograd"],
    ["Europa / Varsovia (Polonia)",         "Europe/Warsaw"],
    ["Europa / Zagreb (Croacia)",           "Europe/Zagreb"],
    ["Europa / Zaporiyia (Ucrania)",        "Europe/Zaporozhye"],
    ["Europa / Zúrich (Suiza)",             "Europe/Zurich"],
    // Índico
    ["Índico / Antananarivo (Madagascar)",  "Indian/Antananarivo"],
    ["Índico / Chagos",                     "Indian/Chagos"],
    ["Índico / Navidad (Australia)",        "Indian/Christmas"],
    ["Índico / Cocos (Keeling)",            "Indian/Cocos"],
    ["Índico / Comoras",                    "Indian/Comoro"],
    ["Índico / Kerguelen (Francia)",        "Indian/Kerguelen"],
    ["Índico / Mahé (Seychelles)",          "Indian/Mahe"],
    ["Índico / Maldivas",                   "Indian/Maldives"],
    ["Índico / Mauricio",                   "Indian/Mauritius"],
    ["Índico / Mayotte (Francia)",          "Indian/Mayotte"],
    ["Índico / Reunión (Francia)",          "Indian/Reunion"],
    // Oceanía / Pacífico
    ["Oceanía / Adelaida (Australia)",      "Australia/Adelaide"],
    ["Oceanía / Brisbane (Australia)",      "Australia/Brisbane"],
    ["Oceanía / Broken Hill (Australia)",   "Australia/Broken_Hill"],
    ["Oceanía / Currie (Australia)",        "Australia/Currie"],
    ["Oceanía / Darwin (Australia)",        "Australia/Darwin"],
    ["Oceanía / Eucla (Australia)",         "Australia/Eucla"],
    ["Oceanía / Hobart (Australia)",        "Australia/Hobart"],
    ["Oceanía / Lindeman (Australia)",      "Australia/Lindeman"],
    ["Oceanía / Lord Howe (Australia)",     "Australia/Lord_Howe"],
    ["Oceanía / Melbourne (Australia)",     "Australia/Melbourne"],
    ["Oceanía / Perth (Australia)",         "Australia/Perth"],
    ["Oceanía / Sídney (Australia)",        "Australia/Sydney"],
    ["Pacífico / Apia (Samoa)",             "Pacific/Apia"],
    ["Pacífico / Auckland (Nueva Zelanda)", "Pacific/Auckland"],
    ["Pacífico / Bougainville (PNG)",       "Pacific/Bougainville"],
    ["Pacífico / Chatham (Nueva Zelanda)",  "Pacific/Chatham"],
    ["Pacífico / Chuuk (Micronesia)",       "Pacific/Chuuk"],
    ["Pacífico / Islas Easter (Chile)",     "Pacific/Easter"],
    ["Pacífico / Efate (Vanuatu)",          "Pacific/Efate"],
    ["Pacífico / Enderbury (Kiribati)",     "Pacific/Enderbury"],
    ["Pacífico / Fakaofo (Tokelau)",        "Pacific/Fakaofo"],
    ["Pacífico / Fiyi",                     "Pacific/Fiji"],
    ["Pacífico / Funafuti (Tuvalu)",        "Pacific/Funafuti"],
    ["Pacífico / Galápagos (Ecuador)",      "Pacific/Galapagos"],
    ["Pacífico / Gambier",                  "Pacific/Gambier"],
    ["Pacífico / Guadalcanal (Salomón)",    "Pacific/Guadalcanal"],
    ["Pacífico / Guam (EE.UU.)",            "Pacific/Guam"],
    ["Pacífico / Honolulu (Hawái, EE.UU.)", "Pacific/Honolulu"],
    ["Pacífico / Johnston (EE.UU.)",        "Pacific/Johnston"],
    ["Pacífico / Kiritimati (Kiribati)",    "Pacific/Kiritimati"],
    ["Pacífico / Kosrae (Micronesia)",      "Pacific/Kosrae"],
    ["Pacífico / Kwajalein (Marshall)",     "Pacific/Kwajalein"],
    ["Pacífico / Majuro (Marshall)",        "Pacific/Majuro"],
    ["Pacífico / Marquesas (Fr. Polinesia)","Pacific/Marquesas"],
    ["Pacífico / Midway (EE.UU.)",          "Pacific/Midway"],
    ["Pacífico / Nauru",                    "Pacific/Nauru"],
    ["Pacífico / Niue",                     "Pacific/Niue"],
    ["Pacífico / Norfolk",                  "Pacific/Norfolk"],
    ["Pacífico / Noumea (Nueva Caledonia)", "Pacific/Noumea"],
    ["Pacífico / Pago Pago (Samoa Am.)",    "Pacific/Pago_Pago"],
    ["Pacífico / Palau",                    "Pacific/Palau"],
    ["Pacífico / Pitcairn",                 "Pacific/Pitcairn"],
    ["Pacífico / Pohnpei (Micronesia)",     "Pacific/Pohnpei"],
    ["Pacífico / Port Moresby (PNG)",       "Pacific/Port_Moresby"],
    ["Pacífico / Rarotonga (Cook)",         "Pacific/Rarotonga"],
    ["Pacífico / Saipán (CNMI)",            "Pacific/Saipan"],
    ["Pacífico / Tahití (Fr. Polinesia)",   "Pacific/Tahiti"],
    ["Pacífico / Tarawa (Kiribati)",        "Pacific/Tarawa"],
    ["Pacífico / Tongatapu (Tonga)",        "Pacific/Tongatapu"],
    ["Pacífico / Wake (EE.UU.)",            "Pacific/Wake"],
    ["Pacífico / Wallis (Francia)",         "Pacific/Wallis"],
    // UTC
    ["UTC (Tiempo Universal Coordinado)",   "UTC"],
].sort((a, b) => a[0].localeCompare(b[0], "es"));

// ════════════════════════════════════════════════════════════
//  ESTADO
// ════════════════════════════════════════════════════════════
let _interval     = null;
let _clockInterval= null;
let _soundInterval= null;
let _negInterval  = null;
let _lapInterval  = null;
let _alarmPollInterval = null;

let _state        = "idle";   // idle | running | paused
let _mode         = "pomodoro"; // pomodoro | timer | stopwatch | clock | clima
let _phase        = "work";   // work | short | long
let _seconds      = 0;
let _sessionCount = 0;
let _totalSeconds = 0;  // duración original de la fase actual
let _swStart      = 0;
let _swAccum      = 0;
let _waitingClick = false;
let _negSeconds   = 0;
let _laps         = [];
let _lastLapTime  = 0;

let _selectedTz   = "America/Bogota";

// NUEVO: ciudad/coordenadas para la pestaña Clima: configurable desde
// Settings > Reloj (guardado en pomodoro_config.json). Estos son los
// valores por defecto de siempre (Medellín) hasta que _loadConfig() los
// reemplace con lo que haya guardado el usuario.
let _weatherCityName = "Medellín, Colombia";
let _weatherLat = 6.2518;
let _weatherLon = -75.5636;

// Clima: cache en memoria: sobrevive a que el DOM del panel se
// reconstruya cada vez que se vuelve a abrir la herramienta (el bug real
// no era Python ni red: era esta bandera sin re-render sobre el DOM nuevo).
let _climaData    = null;
let _climaLoadedAt= 0;

// Alarmas: carpeta "alarmas" dentro de la propia herramienta
let _toolId        = null;
let _alarmDirCache = null;
let _alarms        = [];   // [{name, path}]
let _alarmWork     = null; // ruta mp3 para "fin de trabajo" (pomodoro)
let _alarmBreak    = null; // ruta mp3 para "fin de descanso" (pomodoro)
let _alarmTimer    = null; // ruta mp3 para "fin de temporizador"

let _cfg = { pomodoro: 25, short: 5, long: 15, interval: 4, timerMin: 10 };
// NUEVO: interruptor de notificaciones de escritorio (Settings > Reloj) -
// el campo "notifications" ya se escribía en pomodoro_config.json desde
// hace un tiempo pero nunca se leía de vuelta ni tenía un control en la UI
// para cambiarlo; ahora sí se respeta.
let _notificationsEnabled = true;

// Ícono de carpeta en SVG (currentColor): más discreto que el emoji 📁
const FOLDER_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>';

// ── helpers ─────────────────────────────────────────────────
function norm(s) { return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase(); }
function fmt(s) {
    const m = Math.floor(Math.abs(s) / 60), sec = Math.abs(s) % 60;
    return `${String(m).padStart(2,"0")}:${String(sec).padStart(2,"0")}`;
}
function q(sel)    { return document.querySelector(sel); }
function qAll(sel) { return document.querySelectorAll(sel); }

// NUEVO (notificaciones -- whitelist punto 5): saber si el usuario está
// mirando esta herramienta ahora mismo, para no avisarle en el panel
// lateral de algo que ya tiene delante (la notificación de escritorio de
// abajo, sendDesktopNotification, es aparte -- esta es la nueva, para el
// panel de notificaciones del sidebar). `ctx` (window._toolCtx) es un
// parámetro que main.js le inyecta a todo ui.js -- ver loadToolUi.
function isOnRelojTab() {
    return !!(typeof ctx !== "undefined" && ctx && ctx.activeTool && ctx.activeTool.id === "Reloj");
}

// NUEVO (ícono de bandeja del sistema -- ver tray.rs): a diferencia de
// Syncthing (que corre como proceso propio y Rust puede consultar solo),
// el pomodoro/temporizador vive 100% aquí en JS -- sin este puente, el
// handler de cierre de ventana en Rust no tenía ninguna forma de saber
// "hay un temporizador corriendo". Solo pomodoro/temporizador cuentan (no
// cronómetro/reloj/clima -- el pedido fue explícitamente "un
// pomodoro/temporizador corriendo").
//
// FIX (bug reportado -- el tray se quedaba mostrando el tiempo máximo o
// lo último que vio): antes esto mandaba un STRING ya armado ("12:34
// restantes") en cada tick, re-enviado cada ~15s. El problema es que
// Chromium throttlea agresivamente los setInterval de páginas/ventanas
// OCULTAS -- apenas la ventana se minimizaba a la bandeja, ese reenvío
// periódico dejaba de dispararse de forma confiable, y el tooltip se
// quedaba pegado en lo último que había llegado antes de ocultarse. Ahora
// se manda la fecha/hora ABSOLUTA de fin (epoch en ms) UNA SOLA VEZ por
// arranque/resume -- Rust recalcula "cuánto falta" él solo con su propio
// ticker de fondo (ver start_background_ticker en tray.rs), sin depender
// para nada de que este JS siga corriendo mientras está oculta.
function pushTrayStatus(active) {
    if (!active) window.AtelierStatus?.set("pomo", null);
    if (!active) {
        invoke("reloj_set_active", { active: false, endEpochMs: null, label: null }).catch(() => {});
        return;
    }
    if (_mode !== "pomodoro" && _mode !== "timer") return;
    const label = _mode === "pomodoro"
        ? `Pomodoro (${_phase === "work" ? "Trabajo" : _phase === "short" ? "Descanso corto" : "Descanso largo"})`
        : "Temporizador";
    const endEpochMs = Date.now() + _seconds * 1000;
    window.AtelierStatus?.set("pomo", { end: endEpochMs, label });
    invoke("reloj_set_active", { active: true, endEpochMs, label }).catch(() => {});
}

// NUEVO: notificación de escritorio: antes solo sonaba un audio al
// terminar una fase de pomodoro/temporizador, así que si la app estaba
// minimizada o en otra ventana no había forma de enterarse sin volver a
// mirarla. is_permission_granted/request_permission siguen el mismo
// esquema en todas las plataformas que soporta Tauri aunque en Windows de
// escritorio normalmente ya viene concedido de fábrica.
let _notifyPermChecked = false;
let _notifyPermOk = false;
async function ensureNotifyPermission() {
    if (_notifyPermChecked) return _notifyPermOk;
    try {
        const granted = await invoke("plugin:notification|is_permission_granted");
        _notifyPermOk = granted === true
            ? true
            : (await invoke("plugin:notification|request_permission")) === "granted";
    } catch (e) {
        _notifyPermOk = false;
    }
    _notifyPermChecked = true;
    return _notifyPermOk;
}
async function sendDesktopNotification(title, body) {
    if (!_notificationsEnabled) return;
    try {
        const ok = await ensureNotifyPermission();
        if (!ok) return;
        await invoke("plugin:notification|notify", { options: { title, body } });
    } catch (e) {
        console.warn("Reloj: no se pudo mostrar la notificación:", e);
    }
}

// Envuelve los <input type="number"> de ESTA herramienta con botones ▲▼
// propios (el CSS en style.css ya oculta el spinner nativo, scoped a
// .pomo-root) y permite subir/bajar el valor con la rueda del mouse.
// Vive aquí adentro para no tocar main.js/styles.css del proyecto general.
function _enhanceNumberInputs(root) {
    (root || document).querySelectorAll('input[type="number"]:not([data-spin-enhanced])').forEach(inp => {
        inp.dataset.spinEnhanced = "1";

        const wrap = document.createElement("span");
        wrap.className = "pomo-num-wrap";
        inp.parentNode.insertBefore(wrap, inp);
        wrap.appendChild(inp);

        const btns = document.createElement("span");
        btns.className = "pomo-num-btns";
        const up   = document.createElement("button");
        const down = document.createElement("button");
        up.type = "button";   up.textContent   = "▲"; up.tabIndex   = -1;
        down.type = "button"; down.textContent = "▼"; down.tabIndex = -1;
        btns.append(up, down);
        wrap.appendChild(btns);

        const step  = () => parseFloat(inp.step) || 1;
        const clamp = v => {
            const min = inp.min !== "" ? parseFloat(inp.min) : -Infinity;
            const max = inp.max !== "" ? parseFloat(inp.max) : Infinity;
            return Math.min(max, Math.max(min, v));
        };
        const fire = () => inp.dispatchEvent(new Event("input", { bubbles: true }));

        up.addEventListener("click", e => {
            e.preventDefault();
            inp.value = clamp((parseFloat(inp.value) || 0) + step());
            fire();
        });
        down.addEventListener("click", e => {
            e.preventDefault();
            inp.value = clamp((parseFloat(inp.value) || 0) - step());
            fire();
        });

        inp.addEventListener("wheel", e => {
            e.preventDefault();
            inp.value = clamp((parseFloat(inp.value) || 0) + (e.deltaY < 0 ? step() : -step()));
            fire();
        }, { passive: false });
    });
}

// ════════════════════════════════════════════════════════════
//  RENDERER
// ════════════════════════════════════════════════════════════
// NUEVO (pedido del usuario -- "que cada herramienta tenga sus campos
// personalizados en el ícono de bandeja"): el menú de la bandeja (ver
// rebuild_menu en tray.rs) manda este evento cuando el usuario clickea
// "Detener" ahí -- sin tener que abrir la ventana principal primero.
// Wireado una sola vez (render() de una herramienta persistente solo
// corre al primer montaje). NOTA: no hay "Pausar" desde la bandeja a
// propósito -- pausar ya marca is_timer_active()=false del lado de Rust
// (ver pushTrayStatus/reloj_set_active), así que el submenú entero
// desaparecería apenas se pausara, dejando un "Reanudar" fantasma sin
// nada que lo muestre.
let _trayActionsWired = false;
function wireTrayActions() {
    if (_trayActionsWired) return;
    _trayActionsWired = true;
    listen("reloj-tray-action", (event) => {
        const action = event.payload && event.payload.action;
        if (_state !== "running" && _state !== "paused") return; // nada activo, nada que hacer
        if (action === "stop") {
            RelojRenderer._reset();
        }
    });
}

const RelojRenderer = {

  render(tool, area) {
    _toolId = tool.id;
    clearInterval(_alarmPollInterval);
    wireTrayActions();

    toolOutput.style.display  = "none";
    toolOutput.style.cssText  = "display:none;flex:0;padding:0;";

    const toolView = document.getElementById("tool-view");
    if (toolView) toolView.style.cssText = "flex:1;display:flex;flex-direction:column;overflow:hidden;";

    area.style.cssText = "flex:1;min-height:0;height:100%;overflow:hidden;display:flex;flex-direction:column;padding:0;border:none;";

    area.innerHTML = `
<div class="pomo-root">

  <div class="pomo-tabs tool-top-tabs">
    <button class="pomo-tab active" data-mode="pomodoro">Pomodoro</button>
    <button class="pomo-tab"        data-mode="timer">Temporizador</button>
    <button class="pomo-tab"        data-mode="stopwatch">Cronómetro</button>
    <button class="pomo-tab"        data-mode="clock">Reloj mundial</button>
    <button class="pomo-tab"        data-mode="clima">Clima</button>
  </div>

  <!-- ── POMODORO + TIMER + STOPWATCH ── -->
  <div class="pomo-panel" id="pomo-main-panel">

    <div class="pomo-phase-label" id="pomo-phase-label"></div>

    <div class="pomo-display" id="pomo-display">25:00</div>

    <div class="pomo-session-dots" id="pomo-dots"></div>

    <div class="pomo-sublabel" id="pomo-sublabel">Sesión 0 · Listo</div>

    <div class="pomo-controls">
      <button class="pomo-btn secondary" id="pomo-reset">Reiniciar</button>
      <button class="pomo-btn primary"   id="pomo-start">Iniciar</button>
      <button class="pomo-btn secondary" id="pomo-pause" disabled>Pausar</button>
    </div>

    <div class="pomo-laps" id="pomo-laps" style="display:none"></div>

    <div class="pomo-cfg" id="pomo-cfg">
      <div class="pomo-cfg-row">
        <label>Trabajo <input type="number" id="cfg-pomo"     value="25" min="1" max="90"> min</label>
        <label>Descanso corto <input type="number" id="cfg-short" value="5"  min="1" max="30"> min</label>
        <label>Descanso largo <input type="number" id="cfg-long"  value="15" min="1" max="60"> min</label>
        <label>Sesiones hasta desc. largo <input type="number" id="cfg-interval" value="4" min="1" max="12"></label>
      </div>
      <div class="pomo-alarm-row" id="pomo-alarm-row">
        <div class="pomo-alarm-picker" data-kind="work">
          <span class="pomo-alarm-picker-label">Trabajo</span>
          <button type="button" class="pomo-alarm-trigger" id="alarm-trigger-work">
            <span class="pomo-alarm-trigger-text">Beep predeterminado</span>
            <span class="pomo-alarm-caret">▾</span>
          </button>
          <div class="pomo-alarm-dropdown hidden" id="alarm-dropdown-work"></div>
        </div>
        <div class="pomo-alarm-picker" data-kind="break">
          <span class="pomo-alarm-picker-label">Descanso</span>
          <button type="button" class="pomo-alarm-trigger" id="alarm-trigger-break">
            <span class="pomo-alarm-trigger-text">Beep predeterminado</span>
            <span class="pomo-alarm-caret">▾</span>
          </button>
          <div class="pomo-alarm-dropdown hidden" id="alarm-dropdown-break"></div>
        </div>
        <button type="button" class="pomo-folder-btn" id="alarm-open" title="Abrir carpeta de alarmas">${FOLDER_SVG}</button>
      </div>
    </div>

    <div class="pomo-cfg-timer hidden" id="pomo-cfg-timer">
      <div class="pomo-cfg-row">
        <label>Duración <input type="number" id="cfg-timer" value="10" min="1" max="999"> min</label>
      </div>
      <div class="pomo-alarm-row" id="pomo-alarm-row-timer">
        <div class="pomo-alarm-picker" data-kind="timer">
          <span class="pomo-alarm-picker-label">Sonido</span>
          <button type="button" class="pomo-alarm-trigger" id="alarm-trigger-timer">
            <span class="pomo-alarm-trigger-text">Beep predeterminado</span>
            <span class="pomo-alarm-caret">▾</span>
          </button>
          <div class="pomo-alarm-dropdown hidden" id="alarm-dropdown-timer"></div>
        </div>
        <button type="button" class="pomo-folder-btn" id="alarm-open-timer" title="Abrir carpeta de alarmas">${FOLDER_SVG}</button>
      </div>
    </div>

  </div>

  <!-- Barra de progreso global (solo pomodoro/timer/stopwatch) -->
  <div class="pomo-bar-wrap" id="pomo-bar-wrap">
    <div class="pomo-bar" id="pomo-bar"></div>
  </div>

  <!-- ── RELOJ MUNDIAL ── -->
  <div class="pomo-clock-panel hidden" id="pomo-clock-panel">

    <div class="clock-grid">
      <div class="clock-cell">
        <div class="clock-cell-label">Tu hora local</div>
        <div class="clock-time" id="clock-local">--:--:--</div>
        <div class="clock-date" id="clock-local-date"></div>
      </div>
      <div class="clock-cell">
        <div class="clock-cell-label" id="clock-remote-label">Hora remota</div>
        <div class="clock-time" id="clock-remote">--:--:--</div>
        <div class="clock-date" id="clock-remote-date"></div>
        <div class="clock-diff" id="clock-diff"></div>
      </div>
    </div>

    <div class="clock-search-wrap">
      <div class="clock-search-label">Buscar país o ciudad</div>
      <input type="text" class="clock-search-inp" id="tz-search"
             placeholder="ej: Colombia, Tokio, París…" autocomplete="off">
    </div>

    <div class="tz-list" id="tz-list"></div>

  </div>

  <!-- ── CLIMA ── -->
  <div class="pomo-clock-panel hidden" id="pomo-clima-panel">
    <div class="wth-loading" id="wth-loading">
      <div class="wth-loading-spin">🌀</div>
      <div>Consultando clima…</div>
    </div>
    <div id="wth-content" style="display:none;flex-direction:column;flex:1;overflow-y:auto;"></div>
  </div>

</div>`;

    const r = this;

    // ── tabs ────────────────────────────────────────────────
    qAll(".pomo-tab").forEach(tab => {
        // Elegir el modo que ya está activo no hace nada: cambiar de modo reinicia el temporizador.
        tab.onclick = () => { if (tab.dataset.mode !== _mode) r._switchMode(tab.dataset.mode); };
    });

    // ── cfg inputs ──────────────────────────────────────────
    const cfgMap = { pomo:"pomodoro", short:"short", long:"long", interval:"interval", timer:"timerMin" };
    Object.entries(cfgMap).forEach(([k, prop]) => {
        const inp = q(`#cfg-${k}`);
        if (inp) inp.oninput = () => {
            _cfg[prop] = parseInt(inp.value) || _cfg[prop];
            if (_state === "idle") r._resetDisplay();
            r._saveConfig();
        };
    });

    // ── controles ───────────────────────────────────────────
    q("#pomo-start").onclick = () => r._start();
    q("#pomo-pause").onclick = () => r._pause();
    q("#pomo-reset").onclick = () => r._reset();

    // ── reloj mundial ────────────────────────────────────────
    r._initTzSelect();
    r._resetDisplay();
    r._renderDots();

    // ── spinner ▲▼ + rueda del mouse para los number-inputs de esta
    //    herramienta (cfg-pomo, cfg-short, cfg-long, cfg-interval, cfg-timer) ──
    _enhanceNumberInputs(area);

    // ── config guardada + alarmas (async, no bloquea el render) ──
    (async () => {
        await r._loadConfig();
        const setVal = (id, val) => { const e = q(id); if (e) e.value = val; };
        setVal("#cfg-pomo",     _cfg.pomodoro);
        setVal("#cfg-short",    _cfg.short);
        setVal("#cfg-long",     _cfg.long);
        setVal("#cfg-interval", _cfg.interval);
        setVal("#cfg-timer",    _cfg.timerMin);
        if (_state === "idle") r._resetDisplay();

        await r._loadAlarms();
        r._populateAlarmPickers();
        r._wireAlarmPickers();

        const doOpen = async () => {
            const dir = await r._getAlarmDir();
            invoke("open_url", { url: dir }).catch(() => {});
        };
        const openBtn      = q("#alarm-open");
        const openBtnTimer = q("#alarm-open-timer");
        if (openBtn)      openBtn.onclick      = doOpen;
        if (openBtnTimer) openBtnTimer.onclick = doOpen;

        // Revisa la carpeta de alarmas cada 2s en vez de un botón manual de
        // recargar: si cambió algo, repuebla los dropdowns (pero no si el
        // usuario tiene uno abierto en ese momento, para no interrumpirlo).
        clearInterval(_alarmPollInterval);
        _alarmPollInterval = setInterval(async () => {
            const openDropdown = q(".pomo-alarm-dropdown:not(.hidden)");
            if (openDropdown) return;
            const before = JSON.stringify(_alarms.map(a => a.path));
            await r._loadAlarms();
            const after = JSON.stringify(_alarms.map(a => a.path));
            if (before !== after) r._populateAlarmPickers();
        }, 2000);

        // NUEVO: si el usuario ya está viendo la pestaña Clima cuando la
        // config termina de cargar (poco probable pero posible si cambió de
        // pestaña muy rápido), refresca con la ciudad correcta en vez de
        // dejar los datos de la ciudad anterior/por defecto en memoria.
        if (_mode === "clima") r._loadClima(true);
    })();
  },

  // Se llama al abandonar la herramienta (main.js: prev?.onLeave()) para no
  // dejar intervalos corriendo de fondo sobre un DOM que ya no existe.
  onLeave() {
    clearInterval(_interval);
    clearInterval(_clockInterval);
    clearInterval(_soundInterval);
    clearInterval(_negInterval);
    clearInterval(_alarmPollInterval);
  },

  // ════════════════════════════════════════════════════════
  //  MODO
  // ════════════════════════════════════════════════════════
  _switchMode(mode) {
    const r = this;
    r._reset();
    _mode = mode;

    qAll(".pomo-tab").forEach(t => t.classList.toggle("active", t.dataset.mode === mode));

    const isClock  = mode === "clock";
    const isClima  = mode === "clima";
    const isMain   = !isClock && !isClima;

    q("#pomo-main-panel")   .classList.toggle("hidden", !isMain);
    q("#pomo-clock-panel")  .classList.toggle("hidden", !isClock);
    q("#pomo-clima-panel")  .classList.toggle("hidden", !isClima);
    // La barra de progreso es exclusiva de pomodoro/timer/stopwatch: si se
    // deja visible en reloj mundial / clima queda un rectángulo de color
    // sobrante abajo con el ancho/color que tenía la última vez que corrió.
    q("#pomo-bar-wrap")     .classList.toggle("hidden", !isMain);
    q("#pomo-cfg")          .classList.toggle("hidden",  mode !== "pomodoro");
    q("#pomo-cfg-timer")    .classList.toggle("hidden",  mode !== "timer");
    q("#pomo-laps")         .style.display = mode === "stopwatch" ? "" : "none";

    if (isClock) r._startClock();
    else         r._stopClock();

    if (isClima) r._loadClima();

    if (isMain) r._resetDisplay();
    r._updateFocusMode();
  },

  // ════════════════════════════════════════════════════════
  //  DISPLAY / ANILLO
  // ════════════════════════════════════════════════════════
  _resetDisplay() {
    clearInterval(_interval);
    clearInterval(_negInterval);
    clearInterval(_soundInterval);
    _state = "idle"; _waitingClick = false; _negSeconds = 0;

    const d   = q("#pomo-display");
    const sub = q("#pomo-sublabel");
    if (!d) return;

    if (_mode === "stopwatch") {
        _swAccum = 0; _laps = []; _lastLapTime = 0;
        d.textContent = "00:00:00.0";
        this._updateBar(0, 1);
        if (q("#pomo-laps")) q("#pomo-laps").innerHTML = "";
    } else if (_mode === "timer") {
        _seconds = _cfg.timerMin * 60;
        _totalSeconds = _seconds;
        d.textContent = fmt(_seconds);
        this._updateBar(1, 1);
    } else {
        _phase   = "work";
        _seconds = _cfg.pomodoro * 60;
        _totalSeconds = _seconds;
        d.textContent = fmt(_seconds);
        this._updateBar(1, 1);
    }

    d.className = "pomo-display";
    if (sub) sub.textContent = `Sesión ${_sessionCount} · Listo`;

    q("#pomo-start").disabled = false;
    q("#pomo-start").textContent = "Iniciar";
    q("#pomo-pause").disabled = true;
    this._renderDots();
    this._updateFocusMode();
  },

  // Activa/desactiva el modo "pantalla completa" (número grande, centrado,
  // sin cajas de configuración): solo aplica a pomodoro y temporizador,
  // y solo mientras hay una cuenta en marcha o en pausa (no en idle).
  _updateFocusMode() {
    const panel = q("#pomo-main-panel");
    if (!panel) return;
    const shouldFocus = (_mode === "pomodoro" || _mode === "timer") && _state !== "idle";
    panel.classList.toggle("pomo-focus", shouldFocus);
    if (!shouldFocus) {
        const lbl = q("#pomo-phase-label");
        if (lbl) { lbl.classList.remove("visible"); lbl.textContent = ""; lbl.className = "pomo-phase-label"; }
    }
  },

  // Muestra (con transición suave) el nombre de la fase actual arriba del
  // número: solo tiene sentido en modo pomodoro.
  _setPhaseLabel(text, cls) {
    const lbl = q("#pomo-phase-label");
    if (!lbl) return;
    lbl.textContent = text;
    lbl.className = "pomo-phase-label" + (cls ? " " + cls : "");
    // requestAnimationFrame para que el navegador registre el estado inicial
    // (opacity 0) antes de animar a visible, si no, no hay transición.
    requestAnimationFrame(() => requestAnimationFrame(() => lbl.classList.add("visible")));
  },

  _updateBar(remaining, total) {
    const bar = q("#pomo-bar");
    if (!bar) return;
    const pct = total > 0 ? Math.max(0, (remaining / total) * 100) : 0;
    bar.style.width = pct + "%";
    bar.className = "pomo-bar";
    if (_phase === "short") bar.classList.add("short");
    if (_phase === "long")  bar.classList.add("long");
    if (_negSeconds > 0)   bar.classList.add("alert");
  },

  _renderDots() {
    const wrap = q("#pomo-dots");
    if (!wrap || _mode !== "pomodoro") { if (wrap) wrap.innerHTML = ""; return; }
    const interval = _cfg.interval || 4;
    const total    = interval;
    wrap.innerHTML = "";
    for (let i = 1; i <= total; i++) {
        const dot = document.createElement("div");
        dot.className = "pomo-dot";
        const pos = _sessionCount % interval;
        if (i <= pos) dot.classList.add("done");
        else if (i === pos + 1 && _state === "running") dot.classList.add("now");
        if (i === total) dot.classList.add("long-marker");
        wrap.appendChild(dot);
    }
  },

  // ════════════════════════════════════════════════════════
  //  CONTROLES
  // ════════════════════════════════════════════════════════
  _start() {
    const r = this;
    if (_state === "running") return;
    if (_waitingClick) { r._startNextPhase(); return; }

    if (_mode === "stopwatch" && _state === "idle")   { _swAccum = 0; _swStart = Date.now(); }
    if (_mode === "stopwatch" && _state === "paused") { _swStart = Date.now() - _swAccum * 100; }

    _state = "running";
    q("#pomo-start").disabled  = true;
    q("#pomo-start").textContent = "Corriendo";
    q("#pomo-pause").disabled  = false;
    pushTrayStatus(true);

    if (_mode === "stopwatch") {
        _interval = setInterval(() => {
            const elapsed  = Math.floor((Date.now() - _swStart) / 100);
            _swAccum       = elapsed;
            const totalSec = Math.floor(elapsed / 10);
            const tenths   = elapsed % 10;
            const h = Math.floor(totalSec / 3600);
            const m = Math.floor((totalSec % 3600) / 60);
            const s = totalSec % 60;
            const d = q("#pomo-display");
            if (d) d.innerHTML = `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}<span class="pomo-tenths">.${tenths}</span>`;
            this._updateBar(elapsed % 600, 600); // anillo gira cada minuto
        }, 100);

        // botón pausa actúa también como LAP
        q("#pomo-pause").textContent = "Vuelta";
        q("#pomo-pause").onclick     = () => r._lap();
        // reset actúa como parar
        q("#pomo-reset").textContent = "Detener";
    } else {
        if (_mode === "pomodoro") {
            const phaseText = _phase === "work" ? "Trabajo" : _phase === "short" ? "Descanso corto" : "Descanso largo";
            const phaseCls  = _phase === "work" ? "work"    : _phase === "short" ? "short"          : "long";
            this._setPhaseLabel(phaseText, phaseCls);
        }
        this._updateFocusMode();
        _interval = setInterval(() => {
            _seconds--;
            const d = q("#pomo-display");
            if (d) d.textContent = fmt(_seconds);
            this._updateBar(_seconds, _totalSeconds);
            if (_seconds <= 0) r._onEnd();
        }, 1000);
    }
    this._renderDots();
  },

  _lap() {
    const elapsed   = Math.floor(_swAccum / 10);
    const lapTime   = elapsed - _lastLapTime;
    _lastLapTime    = elapsed;
    _laps.push(lapTime);
    this._renderLaps();
  },

  _renderLaps() {
    const wrap = q("#pomo-laps");
    if (!wrap) return;
    wrap.innerHTML = "";
    const times = [..._laps];
    const minT  = Math.min(...times);
    const maxT  = Math.max(...times);
    times.reverse().forEach((t, i) => {
        const num  = times.length - i;
        const row  = document.createElement("div");
        row.className = "pomo-lap-row" + (t === minT && times.length > 1 ? " best" : t === maxT && times.length > 1 ? " worst" : "");
        const mm   = Math.floor(t / 60), ss = t % 60;
        row.innerHTML = `<span class="lap-num">Vuelta ${num}</span><span class="lap-time">${String(mm).padStart(2,"0")}:${String(ss).padStart(2,"0")}</span>`;
        wrap.appendChild(row);
    });
  },

  _pause() {
    if (_state !== "running" || _mode === "stopwatch") return;
    _state = "paused";
    pushTrayStatus(false);
    clearInterval(_interval);
    q("#pomo-start").disabled   = false;
    q("#pomo-start").textContent = "Continuar";
    q("#pomo-pause").disabled   = true;
    const sub = q("#pomo-sublabel");
    if (sub) sub.textContent = `Sesión ${_sessionCount} · Pausado`;
    if (_mode === "pomodoro") {
        const lbl = q("#pomo-phase-label");
        if (lbl && !/· Pausado$/.test(lbl.textContent)) lbl.textContent += " · Pausado";
    }
  },

  _reset() {
    pushTrayStatus(false);
    clearInterval(_interval);
    clearInterval(_negInterval);
    clearInterval(_soundInterval);
    _waitingClick = false; _negSeconds = 0; _laps = []; _lastLapTime = 0;
    q("#pomo-pause") && (q("#pomo-pause").textContent = "Pausar");
    q("#pomo-pause") && (q("#pomo-pause").onclick = () => this._pause());
    q("#pomo-reset") && (q("#pomo-reset").textContent = "Reiniciar");
    this._resetDisplay();
  },

  _startNextPhase() {
    clearInterval(_negInterval);
    clearInterval(_soundInterval);
    _waitingClick = false; _negSeconds = 0;
    const d = q("#pomo-display");
    if (d) d.className = "pomo-display";
    this._start();
  },

  _onEnd() {
    const r = this;
    clearInterval(_interval);
    _state = "idle";
    // NUEVO (bandeja): la fase terminó -- el pomodoro queda esperando un
    // clic para la siguiente fase (_waitingClick), el temporizador queda
    // en idle -- en los dos casos ya no hay una cuenta regresiva corriendo
    // de verdad, así que ya no hace falta mantener la app viva por esto.
    pushTrayStatus(false);
    r._updateFocusMode(); // vuelve a mostrar cfg/sublabel: la info de "sesión completa" ya la da el sublabel

    if (_mode === "pomodoro") {
        const endedPhase = _phase; // fase que acaba de terminar (antes de reasignar)
        r._startSound(endedPhase === "work" ? "work" : "break");

        _sessionCount++;
        const isLong   = _sessionCount % _cfg.interval === 0;
        _phase         = isLong ? "long" : "short";
        _seconds       = (isLong ? _cfg.long : _cfg.short) * 60;
        _totalSeconds  = _seconds;

        const label    = isLong ? "Descanso largo" : "Descanso corto";
        const mins     = isLong ? _cfg.long : _cfg.short;
        const sub      = q("#pomo-sublabel");
        if (sub) sub.textContent = `Sesión ${_sessionCount} · ¡Toca "${label}" para empezar!`;
        sendDesktopNotification(
            endedPhase === "work" ? "¡Hora de descansar!" : "¡Hora de volver al trabajo!",
            `${label} de ${mins} min: toca "${label}" en Atelier para empezar.`
        );
        // NUEVO (notificaciones -- whitelist punto 5): además del toast de
        // escritorio de arriba (que no depende de qué pestaña estés
        // mirando), esto avisa en el panel lateral -- pero solo si no
        // estás ya mirando esta herramienta.
        if (!isOnRelojTab()) {
            window.AlejoNotify?.push(endedPhase === "work" ? "Pomodoro: ¡hora de descansar!" : "Pomodoro: ¡hora de volver al trabajo!");
        }

        const d = q("#pomo-display");
        if (d) { d.textContent = fmt(_seconds); d.className = "pomo-display alert"; }
        this._updateBar(1, 1);

        q("#pomo-start").disabled    = false;
        q("#pomo-start").textContent = label + ` (${mins} min)`;
        q("#pomo-pause").disabled    = true;
        _waitingClick = true;

        r._startNegCount(d);
        r._renderDots();
    } else {
        // Temporizador: ahora con su propio sonido, igual que el pomodoro
        r._startSound("timer");
        const sub = q("#pomo-sublabel");
        if (sub) sub.textContent = "¡Tiempo! Pulsa Reiniciar";
        sendDesktopNotification("¡Tiempo cumplido!", "El temporizador de Atelier llegó a cero.");
        // NUEVO (notificaciones -- whitelist punto 5): ídem pomodoro más
        // arriba -- panel lateral aparte del toast de escritorio, solo si
        // no estás mirando esta herramienta.
        if (!isOnRelojTab()) window.AlejoNotify?.push("Temporizador: ¡tiempo cumplido!");
        const d = q("#pomo-display");
        r._startNegCount(d);
        q("#pomo-start").disabled = true;
        q("#pomo-pause").disabled = true;
    }
  },

  _startNegCount(displayEl) {
    _negSeconds = 0;
    _negInterval = setInterval(() => {
        _negSeconds++;
        if (displayEl) {
            displayEl.textContent = "-" + fmt(_negSeconds);
            displayEl.className   = "pomo-display alert";
        }
        this._updateBar(0, 1);
    }, 1000);
  },

  // ════════════════════════════════════════════════════════
  //  SONIDOS: beep genérico (fallback) + alarmas MP3 propias
  // ════════════════════════════════════════════════════════
  _startSound(kind) {
    const r = this;
    const hasCustom = (kind === "work"  && _alarmWork)
                   || (kind === "break" && _alarmBreak)
                   || (kind === "timer" && _alarmTimer);
    r._playAlarm(kind);
    if (!hasCustom) {
        // sin mp3 propio elegido: repetir el beep como antes
        let count = 1;
        _soundInterval = setInterval(() => {
            r._playBeep(); count++;
            if (count >= 4) clearInterval(_soundInterval);
        }, 700);
        setTimeout(() => clearInterval(_soundInterval), 3500);
    }
  },

  async _playAlarm(kind) {
    const path = kind === "break" ? _alarmBreak
               : kind === "timer" ? _alarmTimer
               : _alarmWork;
    if (path) await this._playFile(path);
    else      this._playBeep();
  },

  async _playFile(path) {
    try {
        const b64   = await invoke("read_audio_file", { path });
        const audio = new Audio(`data:audio/mpeg;base64,${b64}`);
        audio.volume = 0.85;
        await audio.play().catch(() => {});
    } catch (e) {
        console.warn("No se pudo reproducir la alarma:", e);
        this._playBeep();
    }
  },

  _playBeep() {
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const o   = ctx.createOscillator();
        const g   = ctx.createGain();
        o.connect(g); g.connect(ctx.destination);
        o.frequency.value = 880; o.type = "sine";
        g.gain.setValueAtTime(.25, ctx.currentTime);
        g.gain.exponentialRampToValueAtTime(.001, ctx.currentTime + 0.5);
        o.start(ctx.currentTime); o.stop(ctx.currentTime + 0.5);
    } catch(e) {}
  },

  // ════════════════════════════════════════════════════════
  //  ALARMAS: carpeta dinámica de MP3 propios
  // ════════════════════════════════════════════════════════
  async _getAlarmDir() {
    if (_alarmDirCache) return _alarmDirCache;
    const toolsDir = await invoke("get_user_data_dir");
    _alarmDirCache = `${toolsDir}/${_toolId}/alarmas`;
    return _alarmDirCache;
  },

  async _loadAlarms() {
    try {
        const dir = await this._getAlarmDir();
        // Asegura que la carpeta exista para que el usuario solo tenga que
        // soltar archivos .mp3 ahí sin crearla a mano.
        await invoke("fs_mkdir", { path: dir }).catch(() => {});
        const entries = await invoke("fs_read_dir", { path: dir });
        _alarms = entries
            .filter(e => e.isFile && /\.mp3$/i.test(e.name))
            .map(e => ({ name: e.name.replace(/\.mp3$/i, ""), path: `${dir}/${e.name}` }))
            .sort((a, b) => a.name.localeCompare(b.name, "es"));
    } catch (e) {
        _alarms = [];
        console.warn("No se pudieron cargar las alarmas:", e);
    }
  },

  _alarmGet(kind) {
    return kind === "work" ? _alarmWork : kind === "break" ? _alarmBreak : _alarmTimer;
  },
  _alarmSet(kind, path) {
    if (kind === "work") _alarmWork = path;
    else if (kind === "break") _alarmBreak = path;
    else _alarmTimer = path;
  },

  // Construye el contenido de los 3 dropdowns propios (trabajo/descanso/
  // temporizador): cada opción lleva su ▶ de preview al lado, adentro del
  // propio desplegable, en vez de un botón aparte en la UI.
  _populateAlarmPickers() {
    const r = this;
    ["work", "break", "timer"].forEach(kind => {
        const dropdown = q(`#alarm-dropdown-${kind}`);
        const trigger  = q(`#alarm-trigger-${kind}`);
        if (!dropdown || !trigger) return; // el picker "timer" solo existe en el tab Temporizador

        const current = r._alarmGet(kind);
        const items = [{ name: "Beep predeterminado", path: "" }, ..._alarms];

        dropdown.innerHTML = "";
        items.forEach(item => {
            const row = document.createElement("div");
            row.className = "pomo-alarm-item" + (item.path === (current || "") ? " selected" : "");
            row.dataset.path = item.path;

            const name = document.createElement("span");
            name.className = "pomo-alarm-item-name";
            name.textContent = item.name;
            row.appendChild(name);

            if (item.path) {
                const prev = document.createElement("button");
                prev.type = "button";
                prev.className = "pomo-alarm-item-preview";
                prev.title = "Escuchar";
                prev.textContent = "▶";
                prev.onclick = e => { e.stopPropagation(); r._playFile(item.path); };
                row.appendChild(prev);
            }

            row.onclick = () => {
                r._alarmSet(kind, item.path || null);
                r._saveConfig();
                r._populateAlarmPickers();
                dropdown.classList.add("hidden");
            };

            dropdown.appendChild(row);
        });

        const found  = current ? _alarms.find(a => a.path === current) : null;
        const label  = current ? (found ? found.name : "(archivo no encontrado)") : "Beep predeterminado";
        const textEl = trigger.querySelector(".pomo-alarm-trigger-text");
        if (textEl) textEl.textContent = label;
    });
  },

  // Abre/cierra los desplegables al hacer clic en su botón disparador, y los
  // cierra todos al hacer clic afuera. El listener global se registra una
  // sola vez (el renderer es un singleton reutilizado en cada apertura).
  _wireAlarmPickers() {
    qAll(".pomo-alarm-trigger").forEach(trigger => {
        trigger.onclick = e => {
            e.stopPropagation();
            const dropdown = trigger.nextElementSibling;
            const wasOpen  = dropdown && !dropdown.classList.contains("hidden");
            qAll(".pomo-alarm-dropdown").forEach(d => d.classList.add("hidden"));
            if (dropdown && !wasOpen) dropdown.classList.remove("hidden");
        };
    });
    if (!this._alarmOutsideClickWired) {
        document.addEventListener("click", () => {
            qAll(".pomo-alarm-dropdown").forEach(d => d.classList.add("hidden"));
        });
        this._alarmOutsideClickWired = true;
    }
  },

  // ════════════════════════════════════════════════════════
  //  CONFIGURACIÓN PERSISTENTE (pomodoro_config.json)
  // ════════════════════════════════════════════════════════
  async _loadConfig() {
    try {
        const toolsDir = await invoke("get_user_data_dir");
        const path     = `${toolsDir}/${_toolId}/pomodoro_config.json`;
        const bytes    = await invoke("fs_read_file", { path });
        const text     = new TextDecoder().decode(new Uint8Array(bytes));
        const cfg      = JSON.parse(text);
        if (cfg.pomodoro_duration)    _cfg.pomodoro = cfg.pomodoro_duration;
        if (cfg.short_break)          _cfg.short    = cfg.short_break;
        if (cfg.long_break)           _cfg.long     = cfg.long_break;
        if (cfg.long_break_interval)  _cfg.interval = cfg.long_break_interval;
        if (cfg.timer_minutes)        _cfg.timerMin = cfg.timer_minutes;
        _alarmWork  = cfg.alarm_work  || null;
        _alarmBreak = cfg.alarm_break || null;
        _alarmTimer = cfg.alarm_timer || null;

        // NUEVO: ciudad del clima (Settings > Reloj). Si el config guardado
        // no trae estos campos todavía (archivos viejos, o el usuario nunca
        // entró a Settings), se conservan los valores por defecto de Medellín
        // ya inicializados arriba.
        if (cfg.weather_city_name) _weatherCityName = cfg.weather_city_name;
        if (typeof cfg.weather_lat === "number") _weatherLat = cfg.weather_lat;
        if (typeof cfg.weather_lon === "number") _weatherLon = cfg.weather_lon;
        if (typeof cfg.notifications === "boolean") _notificationsEnabled = cfg.notifications;
    } catch (e) {
        // Sin config guardada todavía (o error de lectura): se usan los
        // valores por defecto ya inicializados en _cfg / _weather*.
    }
  },

  async _saveConfig() {
    try {
        const toolsDir = await invoke("get_user_data_dir");
        const path     = `${toolsDir}/${_toolId}/pomodoro_config.json`;
        const cfg = {
            pomodoro_duration:   _cfg.pomodoro,
            short_break:         _cfg.short,
            long_break:          _cfg.long,
            long_break_interval: _cfg.interval,
            timer_minutes:       _cfg.timerMin,
            auto_start:          true,
            sound_enabled:       true,
            notifications:       _notificationsEnabled,
            alarm_work:          _alarmWork,
            alarm_break:         _alarmBreak,
            alarm_timer:         _alarmTimer,
            // NUEVO: se reescriben también estos tres campos para no
            // perderlos: este mismo archivo es el que edita Settings >
            // Reloj, así que si _saveConfig() (llamado desde los inputs de
            // duración de esta misma herramienta) no los incluyera, los
            // borraría cada vez que el usuario cambia un valor aquí.
            weather_city_name:   _weatherCityName,
            weather_lat:         _weatherLat,
            weather_lon:         _weatherLon,
        };
        const text  = JSON.stringify(cfg, null, 2);
        const bytes = Array.from(new TextEncoder().encode(text));
        await invoke("fs_write_file", { path, data: bytes });
    } catch (e) {
        console.warn("No se pudo guardar la configuración:", e);
    }
  },

  // ════════════════════════════════════════════════════════
  //  RELOJ MUNDIAL
  // ════════════════════════════════════════════════════════
  _initTzSelect() {
    const search = q("#tz-search");
    const list   = q("#tz-list");
    if (!search || !list) return;

    const populate = (filter = "") => {
        const f = norm(filter);
        list.innerHTML = "";
        const filtered = TZ_DATA.filter(([label]) => !f || norm(label).includes(f));
        filtered.forEach(([label, tz]) => {
            const item = document.createElement("div");
            item.className = "tz-item" + (tz === _selectedTz ? " active" : "");
            item.textContent = label;
            item.dataset.tz  = tz;
            item.onclick = () => {
                _selectedTz = tz;
                list.querySelectorAll(".tz-item").forEach(i =>
                    i.classList.toggle("active", i.dataset.tz === tz)
                );
                // Actualizar label del reloj remoto
                const lbl = q("#clock-remote-label");
                if (lbl) lbl.textContent = label;
            };
            list.appendChild(item);
        });
    };

    populate();
    search.oninput = () => populate(search.value);

    // Scroll al item activo inicial
    setTimeout(() => {
        const active = list.querySelector(".tz-item.active");
        if (active) active.scrollIntoView({ block: "center" });
    }, 50);
  },

  _startClock() {
    const tick = () => {
        const now      = new Date();
        const localTz  = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const fmtTime  = tz => now.toLocaleTimeString("es-CO",  { timeZone: tz, hour12: false });
        const fmtDate  = tz => now.toLocaleDateString("es-CO",  { timeZone: tz, weekday: "long", year: "numeric", month: "long", day: "numeric" });

        const lEl = q("#clock-local");
        if (lEl) lEl.textContent = fmtTime(localTz);
        const ldEl = q("#clock-local-date");
        if (ldEl) ldEl.textContent = fmtDate(localTz);

        if (_selectedTz) {
            try {
                const rEl = q("#clock-remote");
                if (rEl) rEl.textContent = fmtTime(_selectedTz);
                const rdEl = q("#clock-remote-date");
                if (rdEl) rdEl.textContent = fmtDate(_selectedTz);

                const found = TZ_DATA.find(([, tz]) => tz === _selectedTz);
                const rlEl  = q("#clock-remote-label");
                if (rlEl && found) rlEl.textContent = found[0];

                // Diferencia horaria
                const offsetLocal  = -now.getTimezoneOffset();
                const remoteDate   = new Date(now.toLocaleString("en-US", { timeZone: _selectedTz }));
                const localDate    = new Date(now.toLocaleString("en-US", { timeZone: localTz }));
                const diffMs       = remoteDate - localDate;
                const diffH        = diffMs / 3600000;
                const diffEl       = q("#clock-diff");
                if (diffEl) {
                    if (Math.abs(diffH) < 0.01) {
                        diffEl.textContent = "Misma hora";
                    } else {
                        const sign = diffH > 0 ? "+" : "";
                        const hh   = Math.floor(Math.abs(diffH));
                        const mm   = Math.round((Math.abs(diffH) - hh) * 60);
                        diffEl.textContent = `${sign}${diffH > 0 ? "+" : ""}${hh}${mm ? `:${String(mm).padStart(2,"0")}` : ""} h respecto a ti`;
                        diffEl.textContent = `${diffH >= 0 ? "+" : ""}${hh}${mm ? `h ${mm}min` : "h"} respecto a tu hora`;
                    }
                }
            } catch(e) {}
        }
    };
    tick();
    _clockInterval = setInterval(tick, 1000);
  },

  _stopClock() { clearInterval(_clockInterval); },

  // ════════════════════════════════════════════════════════
  //  CLIMA (Open-Meteo, sin API key: 100% JS, sin Python)
  // ════════════════════════════════════════════════════════
  _loadClima(force) {
    const r = this;
    const FRESH_MS = 10 * 60 * 1000; // 10 min

    // Si ya tenemos datos recientes en memoria, re-renderiza de inmediato
    // sobre el DOM recién montado (esto es lo que fallaba antes: el panel
    // se reconstruye cada vez que abres la herramienta, pero antes nunca
    // se volvía a llamar a _renderClima sobre el nuevo DOM).
    if (_climaData && !force && (Date.now() - _climaLoadedAt < FRESH_MS)) {
        r._renderClima(_climaData);
        return;
    }

    const loadingEl = q("#wth-loading");
    const contentEl = q("#wth-content");
    if (loadingEl) {
        loadingEl.style.display = "flex";
        loadingEl.className     = "wth-loading";
        loadingEl.innerHTML     = `<div class="wth-loading-spin">🌀</div><div>Consultando clima…</div>`;
    }
    if (contentEl) contentEl.style.display = "none";

    // NUEVO: coordenadas configurables desde Settings > Reloj (antes fijas a
    // Medellín). _weatherLat/_weatherLon ya vienen cargados por _loadConfig().
    const LAT = _weatherLat, LON = _weatherLon;
    const url = `https://api.open-meteo.com/v1/forecast`
      + `?latitude=${LAT}&longitude=${LON}`
      + `&current=temperature_2m,relative_humidity_2m,apparent_temperature,`
      + `precipitation,weather_code,wind_speed_10m,uv_index`
      + `&hourly=temperature_2m,precipitation_probability,weather_code`
      + `&daily=weather_code,temperature_2m_max,temperature_2m_min,`
      + `precipitation_sum,precipitation_probability_max,wind_speed_10m_max,`
      + `uv_index_max,sunrise,sunset`
      + `&timezone=America%2FBogota&forecast_days=2`;

    fetch(url)
      .then(res => res.json())
      .then(data => { _climaData = data; _climaLoadedAt = Date.now(); r._renderClima(data); })
      .catch(err => {
        const el = q("#wth-loading");
        if (el) { el.className = "wth-error"; el.innerHTML = `<div>⚠️ Sin conexión</div><div style="font-size:10px">${err}</div>`; }
      });
  },

  _renderClima(data) {
    const WMO = {0:"☀️",1:"🌤️",2:"⛅",3:"☁️",45:"🌫️",48:"🌫️",51:"🌦️",53:"🌦️",55:"🌧️",61:"🌧️",63:"🌧️",65:"🌧️",71:"🌨️",73:"🌨️",75:"❄️",77:"🌨️",80:"🌦️",81:"🌧️",82:"⛈️",85:"🌨️",86:"❄️",95:"⛈️",96:"⛈️",99:"⛈️"};
    const WMO_DESC = {0:"Despejado",1:"Mayormente despejado",2:"Parcialmente nublado",3:"Nublado",45:"Niebla",51:"Llovizna",61:"Lluvia ligera",63:"Lluvia moderada",65:"Lluvia fuerte",80:"Chubascos",81:"Chubascos moderados",82:"Chubascos fuertes",95:"Tormenta",99:"Tormenta severa"};
    const ico  = c => WMO[c] || "🌡️";
    const desc = c => WMO_DESC[c] || "";
    const fmtT = iso => new Date(iso).toLocaleTimeString("es-CO", { hour:"2-digit", minute:"2-digit", hour12: false });

    // NUEVO: tooltip explicativo por caja: el texto se arma según el valor
    // real de esa caja (no es un texto fijo genérico), para que el usuario
    // entienda qué significa concretamente ese número/porcentaje.
    const tipEsc = s => (s || "").replace(/"/g, "&quot;");
    const tip = (kind, v) => {
      switch (kind) {
        case "humedad":
          if (v < 30) return `Aire seco (${v}%): puede resecar la piel y las vías respiratorias.`;
          if (v < 60) return `Humedad cómoda (${v}%): nivel agradable para el cuerpo.`;
          if (v < 80) return `Ambiente húmedo (${v}%): puede sentirse pesado o bochornoso.`;
          return `Muy húmedo (${v}%): el sudor cuesta evaporarse, sensación de bochorno.`;
        case "viento":
          if (v < 5)  return `Calma (${v} km/h): apenas se perciben brisas.`;
          if (v < 20) return `Brisa suave (${v} km/h): se mueven las hojas de los árboles.`;
          if (v < 39) return `Viento moderado (${v} km/h): mueve ramas y papeles sueltos.`;
          if (v < 62) return `Viento fuerte (${v} km/h): dificulta caminar con paraguas.`;
          return `Viento muy fuerte (${v} km/h): riesgo de daños menores.`;
        case "precip":
          if (v <= 0)  return `Sin lluvia registrada en este momento.`;
          if (v < 2.5) return `Llovizna ligera: ${v} mm acumulados ahora.`;
          if (v < 7.6) return `Lluvia moderada: ${v} mm acumulados ahora.`;
          return `Lluvia intensa: ${v} mm acumulados ahora, posibles charcos.`;
        case "precipSum":
          if (v <= 0)  return `Sin acumulado de lluvia previsto para el día.`;
          if (v < 2.5) return `Acumulado bajo (${v} mm): llovizna ocasional en el día.`;
          if (v < 10)  return `Acumulado moderado (${v} mm) previsto para todo el día.`;
          return `Acumulado alto (${v} mm): día lluvioso.`;
        case "uv":
          if (v < 3)  return `Índice UV bajo (${v}): exposición segura sin protección.`;
          if (v < 6)  return `Índice UV moderado (${v}): se recomienda protector solar.`;
          if (v < 8)  return `Índice UV alto (${v}): usa protección y evita el sol del mediodía.`;
          if (v < 11) return `Índice UV muy alto (${v}): alto riesgo de quemaduras, protégete bien.`;
          return `Índice UV extremo (${v}): evita la exposición directa al sol.`;
        case "lluviaProb":
          if (v <= 20) return `Probabilidad baja (${v}%): poco probable que llueva.`;
          if (v <= 50) return `Probabilidad media (${v}%): podría llover en algún momento del día.`;
          if (v <= 80) return `Probabilidad alta (${v}%): es bastante probable que llueva.`;
          return `Probabilidad muy alta (${v}%): lluvia casi asegurada.`;
        case "amanecer": return `El sol sale hoy a las ${v}.`;
        case "atardecer": return `El sol se oculta hoy a las ${v}.`;
        default: return "";
      }
    };

    const cur  = data.current;
    const day  = data.daily;
    const hr   = data.hourly;
    const now  = new Date();
    const nowH = now.getHours();

    // Horas de hoy y mañana
    const hoursToday = [], hoursTmrw = [];
    hr.time.forEach((t, i) => {
      const dt   = new Date(t);
      const diff = (dt.toDateString() === now.toDateString()) ? 0
                 : dt > now ? 1 : -1;
      const card = { hour: dt.getHours(), temp: hr.temperature_2m[i], rain: hr.precipitation_probability[i], code: hr.weather_code[i] };
      if (diff === 0) hoursToday.push(card);
      else if (diff === 1) hoursTmrw.push(card);
    });

    const hourCards = (hours, dayLabel) => hours.map(h => {
      const cur = dayLabel === "hoy" && h.hour === nowH;
      return `<div class="wth-hour-card${cur ? " current" : ""}">
        <div class="wth-hour-time">${String(h.hour).padStart(2,"0")}:00</div>
        <div class="wth-hour-icon">${ico(h.code)}</div>
        <div class="wth-hour-temp">${Math.round(h.temp)}°</div>
        <div class="wth-hour-rain">${h.rain}%</div>
      </div>`;
    }).join("");

    const daySection = (idx, label) => `
      <div class="wth-day-panel${idx === 1 ? " hidden" : ""}" id="wth-panel-${label}">
        <div class="wth-day-summary">
          <div class="wth-day-icon">${ico(day.weather_code[idx])}</div>
          <div class="wth-day-temps">
            <div class="wth-day-max">${Math.round(day.temperature_2m_max[idx])}°</div>
            <div class="wth-day-min">${Math.round(day.temperature_2m_min[idx])}°</div>
          </div>
        </div>
        <div class="wth-day-meta">
          <div class="wth-day-meta-item" data-tip="${tipEsc(tip("lluviaProb", day.precipitation_probability_max[idx]))}"><div class="wth-day-meta-val">${day.precipitation_probability_max[idx]}%</div><div class="wth-day-meta-lbl">Lluvia</div></div>
          <div class="wth-day-meta-item" data-tip="${tipEsc(tip("precipSum", day.precipitation_sum[idx]))}"><div class="wth-day-meta-val">${day.precipitation_sum[idx]} mm</div><div class="wth-day-meta-lbl">Precipit.</div></div>
          <div class="wth-day-meta-item" data-tip="${tipEsc(tip("viento", Math.round(day.wind_speed_10m_max[idx])))}"><div class="wth-day-meta-val">${Math.round(day.wind_speed_10m_max[idx])} km/h</div><div class="wth-day-meta-lbl">Viento</div></div>
          <div class="wth-day-meta-item" data-tip="${tipEsc(tip("uv", day.uv_index_max[idx]))}"><div class="wth-day-meta-val">${day.uv_index_max[idx]}</div><div class="wth-day-meta-lbl">UV</div></div>
          <div class="wth-day-meta-item" data-tip="${tipEsc(tip("amanecer", fmtT(day.sunrise[idx])))}"><div class="wth-day-meta-val">${fmtT(day.sunrise[idx])}</div><div class="wth-day-meta-lbl">Amanecer</div></div>
          <div class="wth-day-meta-item" data-tip="${tipEsc(tip("atardecer", fmtT(day.sunset[idx])))}"><div class="wth-day-meta-val">${fmtT(day.sunset[idx])}</div><div class="wth-day-meta-lbl">Atardecer</div></div>
        </div>
        <div class="wth-hours-label">Por hora</div>
        <div class="wth-hours">${hourCards(idx === 0 ? hoursToday : hoursTmrw, label)}</div>
      </div>`;

    q("#wth-loading").style.display = "none";
    const content = q("#wth-content");
    content.style.display = "flex";
    content.innerHTML = `
      <div class="wth-hero">
        <div class="wth-hero-icon">${ico(cur.weather_code)}</div>
        <div class="wth-hero-info">
          <div class="wth-hero-temp">${Math.round(cur.temperature_2m)}°C</div>
          <div class="wth-hero-desc">${desc(cur.weather_code)} · ${_weatherCityName}</div>
          <div class="wth-hero-feels">Sensación ${Math.round(cur.apparent_temperature)}°C</div>
        </div>
      </div>
      <div class="wth-stats">
        <div class="wth-stat" data-tip="${tipEsc(tip("humedad", cur.relative_humidity_2m))}"><div class="wth-stat-val">${cur.relative_humidity_2m}%</div><div class="wth-stat-lbl">Humedad</div></div>
        <div class="wth-stat" data-tip="${tipEsc(tip("viento", Math.round(cur.wind_speed_10m)))}"><div class="wth-stat-val">${Math.round(cur.wind_speed_10m)} km/h</div><div class="wth-stat-lbl">Viento</div></div>
        <div class="wth-stat" data-tip="${tipEsc(tip("precip", cur.precipitation))}"><div class="wth-stat-val">${cur.precipitation} mm</div><div class="wth-stat-lbl">Precipit.</div></div>
        <div class="wth-stat" data-tip="${tipEsc(tip("uv", cur.uv_index))}"><div class="wth-stat-val">${cur.uv_index}</div><div class="wth-stat-lbl">UV</div></div>
      </div>
      <div class="wth-tabs">
        <button class="wth-tab active" data-panel="hoy">Hoy</button>
        <button class="wth-tab"        data-panel="manana">Mañana</button>
      </div>
      ${daySection(0, "hoy")}
      ${daySection(1, "manana")}`;

    content.querySelectorAll(".wth-tab").forEach(tab => {
      tab.onclick = () => {
        content.querySelectorAll(".wth-tab").forEach(t => t.classList.toggle("active", t === tab));
        q("#wth-panel-hoy")   .classList.toggle("hidden", tab.dataset.panel !== "hoy");
        q("#wth-panel-manana").classList.toggle("hidden", tab.dataset.panel !== "manana");
      };
    });

    setTimeout(() => {
      const cur = q(".wth-hour-card.current");
      if (cur) cur.scrollIntoView({ inline: "center", behavior: "smooth" });
    }, 100);
  },

  onOutput() {},
  onDone()   {}

}; // RelojRenderer
registerRenderer("pomodoro", RelojRenderer);

})(); // IIFE