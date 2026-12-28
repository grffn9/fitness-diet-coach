/**
 * Extra calories by trimester, after NIDDK's "Health Tips for Pregnant Women": at a healthy weight,
 * none in the first trimester, about 340 a day in the second and about 450 in the third. It bases
 * this on the weight before pregnancy, and its weight advice is for one baby.
 */
import { activeTherapies, isCalendarDate } from "./profile.ts";
import type { Profile } from "./types.ts";

const SECOND_TRIMESTER_KCAL = 340;
const THIRD_TRIMESTER_KCAL = 450;

/** Days from the due date (40 weeks) back to the last period, week 14 and week 28. */
const PREGNANCY_DAYS = 280;
const SECOND_TRIMESTER_DAYS = 182;
const THIRD_TRIMESTER_DAYS = 84;
/** How long past the due date (42 weeks) someone may well still be pregnant. */
const OVERDUE_DAYS = 14;

/** NIDDK's upper end for the whole pregnancy at a healthy weight, 35 lb. */
const MOST_EXPECTED_GAIN_KG = 16;

/** Notes about more than one baby. Older twins count too: then a clinician is asked, not the app. */
const MULTIPLES =
  /\b(twins?|triplets?|quadruplets?|quintuplets?|multiples|(multiple|twin) (pregnanc\w+|gestations?|births?|babies)|(more than one|two|three|four|[2-5]) (babies|fetus(es)?)|(mono|di)chorionic|mcda|dcda|mcma)\b/i;
const NOT_MULTIPLES =
  /\b(not|no|isn['’]t|aren['’]t) ((having|expecting|carrying|pregnant with) )?(twins|triplets|multiples)\b(?! ?\?)/gi;

function mentionsMultiples(profile: Profile): boolean {
  return [
    profile.goalNotes,
    profile.injuries,
    profile.medications,
    profile.medicalNotes,
    profile.dietNotes,
    ...activeTherapies(profile).flatMap((t) => [t.condition, t.clinicianRestrictions]),
  ].some((text) => MULTIPLES.test(text.replace(NOT_MULTIPLES, " ")));
}

/**
 * Why the usual figures don't fit this person, or null when they do. The profile's weight stands in
 * for the weight before pregnancy: today's weigh-in includes the pregnancy's own gain, which would
 * take the extra away from many people as they gain normally.
 */
function whyNotUsual(profile: Profile, latestKg: number): string | null {
  if (profile.age < 18) return "you're under 18";
  if (mentionsMultiples(profile)) return "your notes mention more than one baby";
  const bmi = profile.weightKg / (profile.heightCm / 100) ** 2;
  if (bmi < 18.5 || bmi >= 25) {
    return "the weight on your profile, read as your weight before pregnancy, is outside BMI 18.5 to 24.9";
  }
  if (latestKg - profile.weightKg > MOST_EXPECTED_GAIN_KG) {
    return `your last weigh-in is over ${MOST_EXPECTED_GAIN_KG} kg above the weight on your profile, so that may not be your weight before pregnancy`;
  }
  return null;
}

const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000;

/**
 * The calories to add to maintenance on `date` for someone who is pregnant, and the reason to show.
 * Whenever the stage or the person's fit with the usual figures is unclear, it adds none and
 * points to their clinician.
 */
export function pregnancyCalories(
  profile: Profile,
  latestKg: number,
  date: string | undefined,
): { extra: number; reason: string } {
  const none = (why: string, next: string) => ({
    extra: 0,
    reason: `No extra pregnancy calories added, because ${why}. ${next}`,
  });
  const ask = "Ask your clinician how much more you need.";
  // Checked again here, since a saved profile can be older than the field or edited by hand.
  const due = isCalendarDate(profile.pregnancyDueDate) ? profile.pregnancyDueDate : null;
  const daysLeft = due && date ? dayNumber(due) - dayNumber(date) : null;

  if (daysLeft !== null && daysLeft < -OVERDUE_DAYS) {
    return none(
      "your due date has passed",
      "Update or clear it in your profile, and ask your clinician how much you need now.",
    );
  }
  const unusual = whyNotUsual(profile, latestKg);
  if (unusual) return none(unusual, ask);
  if (daysLeft === null) {
    return none(
      "your profile has no due date",
      `${ask} With a due date, the target can follow your trimester.`,
    );
  }
  if (daysLeft > PREGNANCY_DAYS) {
    return none("your due date is over 40 weeks away", `Check it in your profile. ${ask}`);
  }
  if (daysLeft > SECOND_TRIMESTER_DAYS) {
    return {
      extra: 0,
      reason:
        "First trimester: no extra calories are usually needed yet. If your clinician gave you a number, follow that one.",
    };
  }
  const third = daysLeft <= THIRD_TRIMESTER_DAYS;
  const extra = third ? THIRD_TRIMESTER_KCAL : SECOND_TRIMESTER_KCAL;
  const later = third ? " You may need less in the final weeks." : "";
  const overdue =
    daysLeft < 0 ? " Your due date has passed, so update or clear it when things change." : "";
  return {
    extra,
    reason: `${third ? "Third" : "Second"} trimester: +${extra} kcal, the usual amount for one baby and a healthy weight before pregnancy (read from your profile).${later} If your clinician gave you a number, follow that one.${overdue}`,
  };
}
