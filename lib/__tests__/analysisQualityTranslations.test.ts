import {
  MEASUREMENT_QUALITY_ISSUES,
} from "../measurementResultStore";
import en from "../../src/i18n/locales/en.json";
import es from "../../src/i18n/locales/es.json";
import fr from "../../src/i18n/locales/fr.json";
import ja from "../../src/i18n/locales/ja.json";
import ko from "../../src/i18n/locales/ko.json";
import pt from "../../src/i18n/locales/pt.json";
import zhHans from "../../src/i18n/locales/zh-Hans.json";

const locales = { en, es, fr, ja, ko, pt, "zh-Hans": zhHans };

describe("analysis quality translations", () => {
  test.each(Object.entries(locales))(
    "%s includes every user-visible diagnostic reason",
    (_locale, resources) => {
      const results = resources.results as Record<string, string>;
      for (const issue of MEASUREMENT_QUALITY_ISSUES) {
        const key = `quality_issue_${issue.replace(/-/g, "_")}`;
        expect(results[key]).toEqual(expect.any(String));
        expect(results[key].length).toBeGreaterThan(0);
      }
      expect(resources.processing.diagnostic_ready.length).toBeGreaterThan(0);
    }
  );
});
