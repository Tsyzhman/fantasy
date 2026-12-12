/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#player-identity */
import { normalizeFantasyPlayerIdentityName } from "./player-identity";

// The numeric IDs point to the public FotMob player pages. The separate
// Sports.ru stat IDs, club and dates were checked against 2026/27 prices.
// A reviewed spelling does not authorize an arbitrary club or a synthetic ID.
export type ReviewedSportsIdentity = {
  stat: string; club: bigint; born: string; id: bigint; name: string; slug: string;
};

export const reviewedSportsIdentities: readonly ReviewedSportsIdentity[] = [
  { stat: "joshua_abe", club: 8650n, born: "2010-07-17", id: 1832921n, name: "Joshua Abe", slug: "joshua-abe" },
  { stat: "joshua_sonni_lambie", club: 8650n, born: "2007-11-16", id: 1644308n, name: "Joshua Sonni-Lambie", slug: "joshua-sonni-lambie" },
  { stat: "joseph_junior_andreou_gabriel", club: 10260n, born: "2010-10-06", id: 1737914n, name: "Joseph Gabriel", slug: "joseph-gabriel" },
  { stat: "olutayo_peter_gabriel_subuloye", club: 8455n, born: "2007-12-18", id: 1682325n, name: "Olutayo Subuloye", slug: "olutayo-subuloye" },
  { stat: "alexander_borto", club: 9879n, born: "2003-11-06", id: 1477570n, name: "Alex Borto", slug: "alex-borto" },
  { stat: "daryl_ombang", club: 8463n, born: "2005-07-11", id: 1708698n, name: "Darryl Ombang", slug: "darryl-ombang" },
  { stat: "rory_mahady", club: 8463n, born: "2006-08-16", id: 1683833n, name: "Rory Mahady", slug: "rory-mahady" },
  { stat: "dylan_charlton", club: 10261n, born: "2006-07-02", id: 1344589n, name: "Dylan Charlton", slug: "dylan-charlton" },
  { stat: "ben_kindon", club: 8472n, born: "2007-03-13", id: 1683623n, name: "Ben Kindon", slug: "ben-kindon" },
  { stat: "matheos_ferreira", club: 10261n, born: "2008-08-02", id: 1531976n, name: "Matheos Ferreira", slug: "matheos-ferreira" },
  { stat: "oliver_pickles", club: 8463n, born: "2007-10-11", id: 1640218n, name: "Ollie Pickles", slug: "ollie-pickles" },
  { stat: "mahamadou_sangare_20070306", club: 8456n, born: "2007-03-06", id: 1586389n, name: "Mahamadou Sangaré", slug: "mahamadou-sangare" },
  { stat: "matthew_hendersson_hall", club: 8456n, born: "2006-12-08", id: 1578916n, name: "Matty Henderson-Hall", slug: "matty-henderson-hall" },
  { stat: "oluwatoyosi_joshua_adewale_ogunnaike", club: 9825n, born: "2008-04-04", id: 1727880n, name: "Josh Ogunnaike", slug: "josh-ogunnaike" },
  { stat: "yakiv_kinareykin", club: 10205n, born: "2003-10-22", id: 1400240n, name: "Yakiv Kinareikin", slug: "yakiv-kinareikin" },
  { stat: "takato_yamamoto", club: 9789n, born: "2007-08-24", id: 1900452n, name: "Takato Yamamoto", slug: "takato-yamamoto" },
  { stat: "tom_lasse_faust", club: 9789n, born: "2008-05-21", id: 1835036n, name: "Tom Faust", slug: "tom-faust" },
  { stat: "maximilian_tobias_herwerth", club: 10269n, born: "2006-02-09", id: 1663160n, name: "Maximilian Herwerth", slug: "maximilian-herwerth" },
  { stat: "karel_belzik", club: 7787n, born: "2007-10-16", id: 1647595n, name: "Karel Belzík", slug: "assist-karel-belzik" },
  { stat: "adam_ayari", club: 9847n, born: "2008-03-30", id: 1830690n, name: "Adam Ayari", slug: "adam-ayari" },
  { stat: "noa_bezeme", club: 9847n, born: "2007-06-28", id: 1830683n, name: "Noa Bezeme", slug: "noa-bezeme" },
  { stat: "rayan_abo_el_nay", club: 9847n, born: "2007-05-14", id: 1830688n, name: "Rayan Abo El Nay", slug: "rayan-abo-el-nay" },
  { stat: "roko_mijatovic", club: 9823n, born: "2008-02-13", id: 1910420n, name: "Roko Mijatović", slug: "roko-mijatovic" },
  { stat: "simon_schaff", club: 9823n, born: "2009-03-03", id: 2100370n, name: "Simon Schaff", slug: "simon-schaff" },
  { stat: "tim_binder_20070130", club: 9823n, born: "2007-01-30", id: 1740666n, name: "Tim Binder", slug: "tim-binder" },
  { stat: "bogdan_levandovskiy", club: 8698n, born: "2008-06-27", id: 2459341n, name: "Bogdan Levandovskiy", slug: "bogdan-levandovskiy" }
];

const byStat = new Map(reviewedSportsIdentities.map(record => [record.stat, record]));

export function reviewedSportsIdentity(
  price: { providerStatPlayerId?: string | null; providerBirthDate?: Date | null; season?: string },
  teamId: bigint, player: { id?: bigint; name: string; birthDate?: Date | null }, id = player.id
) {
  if (price.season !== "2026/2027" || !price.providerBirthDate || !player.birthDate) return false;
  const record = byStat.get(price.providerStatPlayerId ?? "");
  return !!record && record.club === teamId && record.id === id
    && record.born === price.providerBirthDate.toISOString().slice(0, 10)
    && record.born === player.birthDate.toISOString().slice(0, 10)
    && normalizeFantasyPlayerIdentityName(record.name) === normalizeFantasyPlayerIdentityName(player.name);
}
