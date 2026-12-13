import { hoursError, isPastClosing } from './hours';

const weekdays9to21 = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opensAt: '09:00', closesAt: '21:00' }));
const at = (weekday: number, hhmm: string) => ({ weekday, minutes: Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)) });

describe('isPastClosing', () => {
  it('waits for closing time plus the buffer', () => {
    expect(isPastClosing(at(3, '21:30'), weekdays9to21, 60)).toBe(false);
    expect(isPastClosing(at(3, '22:00'), weekdays9to21, 60)).toBe(true);
  });

  it('a closed day never counts as past closing (no hours = no alerts)', () => {
    expect(isPastClosing(at(0, '23:00'), weekdays9to21, 60)).toBe(false);
  });

  it('handles branches that close after midnight', () => {
    const bar = [{ weekday: 5, opensAt: '16:00', closesAt: '02:00' }]; // Friday into Saturday
    expect(isPastClosing(at(5, '23:59'), bar, 30)).toBe(false);
    expect(isPastClosing(at(6, '02:15'), bar, 30)).toBe(false);
    expect(isPastClosing(at(6, '02:30'), bar, 30)).toBe(true);
  });
});

describe('hoursError', () => {
  it('accepts a normal week and rejects bad input', () => {
    expect(hoursError(weekdays9to21)).toBeNull();
    expect(hoursError([{ weekday: 1, opensAt: '9am', closesAt: '21:00' }])).toMatch(/HH:MM/);
    expect(hoursError([{ weekday: 1, opensAt: '09:00', closesAt: '09:00' }])).toMatch(/differ/);
    expect(hoursError([...weekdays9to21, { weekday: 1, opensAt: '10:00', closesAt: '11:00' }])).toMatch(/once/);
  });
});
