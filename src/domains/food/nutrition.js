// A bundled table of common foods, the fallback after the owner's own food memory
// (docs/DATA-MODEL.md, section 2): own history first, then this table, then Claude's estimate.
//
// Source: USDA FoodData Central, SR Legacy (U.S. Department of Agriculture, Agricultural Research
// Service; public domain). Values are per 100 g of the food as eaten (cooked where it says so),
// rounded; the portion is a common household measure with its weight in grams, so nutrition for
// any amount is per-100-g values scaled by grams. A few branded-style items (a can of cola, a
// pizza-chain slice) use SR Legacy's generic entries. Sugar, saturated fat and sodium are given
// where the entry is well established and left out (null) otherwise.
// A sample of 196 rows (the common staples first, then every category) was checked against the
// FDC SR Legacy entries and their portion weights on 2026-12-06 and corrected where they were
// off; the rest are close estimates from the same source, not individually verified.
// The recipe-staple rows near the end (raw meat, broth, canned goods, cheese by the cup) were taken
// straight from the SR Legacy download on 2026-12-06, each with its fdcId.
//
// Row: [names ('|' separates synonyms), unit, grams per unit, kcal, protein g, carbs g, fat g,
//       fiber g, sugar g?, saturated fat g?, sodium mg?]
// Names are matched by their food key (case, accents, plurals and word order ignored), exactly:
// "grilled chicken breast" finds "chicken breast, grilled", but "chicken burrito" finds nothing,
// so a dish is never priced as one of its ingredients.

const ROWS = [
  // ---------------- fruit
  ['apple', 'piece', 182, 52, 0.3, 13.8, 0.2, 2.4, 10.4, 0, 1],
  ['banana', 'piece', 118, 89, 1.1, 22.8, 0.3, 2.6, 12.2, 0.1, 1],
  ['orange', 'piece', 131, 47, 0.9, 11.8, 0.1, 2.4, 9.4, 0, 0],
  ['clementine|mandarin|tangerine|cutie', 'piece', 74, 47, 0.9, 12.0, 0.2, 1.7, 9.2, 0, 1],
  ['pear', 'piece', 178, 57, 0.4, 15.2, 0.1, 3.1, 9.8, 0, 1],
  ['peach', 'piece', 150, 39, 0.9, 9.5, 0.3, 1.5, 8.4, 0, 0],
  ['nectarine', 'piece', 142, 44, 1.1, 10.6, 0.3, 1.7, 7.9, 0, 0],
  ['plum', 'piece', 66, 46, 0.7, 11.4, 0.3, 1.4, 9.9, 0, 0],
  ['apricot', 'piece', 35, 48, 1.4, 11.1, 0.4, 2.0, 9.2, 0, 1],
  ['kiwi|kiwifruit', 'piece', 69, 61, 1.1, 14.7, 0.5, 3.0, 9.0, 0, 3],
  ['mango', 'cup', 165, 60, 0.8, 15.0, 0.4, 1.6, 13.7, 0.1, 1],
  ['pineapple', 'cup', 165, 50, 0.5, 13.1, 0.1, 1.4, 9.9, 0, 1],
  ['strawberry', 'cup', 152, 32, 0.7, 7.7, 0.3, 2.0, 4.9, 0, 1],
  ['blueberry', 'cup', 148, 57, 0.7, 14.5, 0.3, 2.4, 10.0, 0, 1],
  ['raspberry', 'cup', 123, 52, 1.2, 11.9, 0.7, 6.5, 4.4, 0, 1],
  ['blackberry', 'cup', 144, 43, 1.4, 9.6, 0.5, 5.3, 4.9, 0, 1],
  ['grape', 'cup', 151, 69, 0.7, 18.1, 0.2, 0.9, 15.5, 0.1, 2],
  ['cherry|sweet cherries', 'cup', 138, 63, 1.1, 16.0, 0.2, 2.1, 12.8, 0, 0],
  ['watermelon', 'cup', 152, 30, 0.6, 7.6, 0.2, 0.4, 6.2, 0, 1],
  ['cantaloupe', 'cup', 160, 34, 0.8, 8.2, 0.2, 0.9, 7.9, 0.1, 16],
  ['honeydew|honeydew melon', 'cup', 170, 36, 0.5, 9.1, 0.1, 0.8, 8.1, 0, 18],
  ['grapefruit', 'piece', 246, 42, 0.8, 10.7, 0.1, 1.6, 6.9, 0, 0],
  ['avocado', 'piece', 150, 160, 2.0, 8.5, 14.7, 6.7, 0.7, 2.1, 7],
  ['lemon', 'piece', 58, 29, 1.1, 9.3, 0.3, 2.8, 2.5, 0, 2],
  ['lime', 'piece', 67, 30, 0.7, 10.5, 0.2, 2.8, 1.7, 0, 2],
  ['pomegranate seeds|pomegranate arils|pomegranate', 'cup', 174, 83, 1.7, 18.7, 1.2, 4.0, 13.7, 0.1, 3],
  ['papaya', 'cup', 145, 43, 0.5, 10.8, 0.3, 1.7, 7.8, 0.1, 8],
  ['fig|fresh fig', 'piece', 50, 74, 0.8, 19.2, 0.3, 2.9, 16.3, 0.1, 1],
  ['date|medjool date', 'piece', 24, 277, 1.8, 75.0, 0.2, 6.7, 66.5, 0, 1],
  ['raisins', 'cup', 145, 299, 3.3, 79.3, 0.3, 4.5, 65.2, 0.1, 26],
  ['dried apricots', 'cup', 130, 241, 3.4, 62.6, 0.5, 7.3, 53.4, 0, 10],
  ['prunes|dried plums', 'piece', 9.5, 240, 2.2, 63.9, 0.4, 7.1, 38.1, 0.1, 2],
  ['dried cranberries|craisins', 'cup', 120, 308, 0.2, 82.4, 1.1, 5.3, 65.0, 0.1, 5],
  ['applesauce|unsweetened applesauce', 'cup', 244, 42, 0.2, 11.3, 0.1, 1.1, 9.4, 0, 2],
  ['lychee', 'piece', 10, 66, 0.8, 16.5, 0.4, 1.3, 15.2, 0.1, 1],
  ['plantain|cooked plantain', 'cup', 154, 116, 0.8, 31.2, 0.2, 2.3, 14.0, 0.1, 5],
  ['canned peaches|peaches in juice', 'cup', 248, 44, 0.6, 11.6, 0, 1.3, 10.4, 0, 4],
  ['coconut water', 'cup', 240, 19, 0.7, 3.7, 0.2, 1.1, 2.6, 0.2, 105],
  ['cranberries', 'cup', 100, 46, 0.5, 12.0, 0.1, 4.6, 4.0, 0, 2],
  ['star fruit|carambola', 'piece', 91, 31, 1.0, 6.7, 0.3, 2.8, 4.0, 0, 2],
  ['guava', 'piece', 55, 68, 2.6, 14.3, 1.0, 5.4, 8.9, 0.3, 2],
  ['persimmon', 'piece', 168, 70, 0.6, 18.6, 0.2, 3.6, 12.5, 0, 1],
  ['orange juice|oj', 'cup', 248, 45, 0.7, 10.4, 0.2, 0.2, 8.4, 0, 1],
  ['apple juice', 'cup', 248, 46, 0.1, 11.3, 0.1, 0.2, 9.6, 0, 4],
  ['grape juice', 'cup', 253, 60, 0.4, 14.8, 0.1, 0.2, 14.2, 0, 5],
  ['cranberry juice|cranberry juice cocktail', 'cup', 253, 46, 0, 12.2, 0.1, 0, 12.1, 0, 2],
  ['lemonade', 'cup', 248, 40, 0.1, 10.4, 0, 0, 9.8, 0, 3],
  ['tomato juice', 'cup', 243, 17, 0.9, 3.5, 0.3, 0.4, 2.6, 0, 253],
  ['coconut meat|fresh coconut|shredded coconut unsweetened', 'cup', 80, 354, 3.3, 15.2, 33.5, 9, 6.2, 29.7, 20],
  ['dried fig|dried figs', 'piece', 8.4, 249, 3.3, 63.9, 0.9, 9.8, 47.9, 0.1, 10],
  ['passion fruit|passionfruit', 'piece', 18, 97, 2.2, 23.4, 0.7, 10.4, 11.2, 0.1, 28],
  ['jackfruit', 'cup', 165, 95, 1.7, 23.3, 0.6, 1.5, 19.1, 0.2, 2],
  ['currants|dried currants|zante currants', 'cup', 144, 283, 4.1, 74.1, 0.3, 6.8, 67.3, 0, 8],
  ['pineapple juice', 'cup', 250, 53, 0.4, 12.9, 0.1, 0.2, 10, 0, 2],
  ['grapefruit juice', 'cup', 247, 39, 0.5, 9.2, 0.1, 0.1, null, 0, 1],
  ['prune juice', 'cup', 256, 71, 0.6, 17.5, 0, 1, 16.5, 0, 4],
  ['carrot juice', 'cup', 236, 40, 1, 9.3, 0.2, 0.8, 3.9, 0, 66],

  // ---------------- vegetables
  ['broccoli|raw broccoli', 'cup', 91, 34, 2.8, 6.6, 0.4, 2.6, 1.7, 0, 33],
  ['cooked broccoli|steamed broccoli|boiled broccoli|roasted broccoli', 'cup', 156, 35, 2.4, 7.2, 0.4, 3.3, 1.4, 0.1, 41],
  ['carrot', 'piece', 61, 41, 0.9, 9.6, 0.2, 2.8, 4.7, 0, 69],
  ['baby carrots', 'piece', 10, 35, 0.6, 8.2, 0.1, 2.9, 4.8, 0, 78],
  ['celery', 'stalk', 40, 16, 0.7, 3.0, 0.2, 1.6, 1.3, 0, 80],
  ['cucumber', 'cup', 104, 15, 0.7, 3.6, 0.1, 0.5, 1.7, 0, 2],
  ['tomato', 'piece', 123, 18, 0.9, 3.9, 0.2, 1.2, 2.6, 0, 5],
  ['cherry tomatoes|grape tomatoes', 'cup', 149, 18, 0.9, 3.9, 0.2, 1.2, 2.6, 0, 5],
  ['romaine|romaine lettuce|lettuce', 'cup', 47, 17, 1.2, 3.3, 0.3, 2.1, 1.2, 0, 8],
  ['iceberg lettuce|iceberg', 'cup', 72, 14, 0.9, 3.0, 0.1, 1.2, 2.0, 0, 10],
  ['spinach|baby spinach|raw spinach', 'cup', 30, 23, 2.9, 3.6, 0.4, 2.2, 0.4, 0.1, 79],
  ['cooked spinach|sauteed spinach|steamed spinach', 'cup', 180, 23, 3.0, 3.8, 0.3, 2.4, 0.4, 0, 70],
  ['kale', 'cup', 21, 35, 2.9, 4.4, 1.5, 4.1, 1.0, 0.2, 53],
  ['arugula|rocket', 'cup', 20, 25, 2.6, 3.7, 0.7, 1.6, 2.1, 0.1, 27],
  ['cabbage', 'cup', 89, 25, 1.3, 5.8, 0.1, 2.5, 3.2, 0, 18],
  ['red cabbage', 'cup', 89, 31, 1.4, 7.4, 0.2, 2.1, 3.8, 0, 27],
  ['bok choy', 'cup', 70, 13, 1.5, 2.2, 0.2, 1.0, 1.2, 0, 65],
  ['cauliflower', 'cup', 107, 25, 1.9, 5.0, 0.3, 2.0, 1.9, 0.1, 30],
  ['zucchini', 'cup', 113, 17, 1.2, 3.1, 0.3, 1.0, 2.5, 0.1, 8],
  ['yellow squash|summer squash', 'cup', 113, 16, 1.2, 3.4, 0.2, 1.1, 2.2, 0, 2],
  ['bell pepper|red bell pepper|red pepper', 'piece', 119, 31, 1.0, 6.0, 0.3, 2.1, 4.2, 0, 4],
  ['green bell pepper|green pepper', 'piece', 119, 20, 0.9, 4.6, 0.2, 1.7, 2.4, 0.1, 3],
  ['onion|yellow onion|red onion', 'piece', 110, 40, 1.1, 9.3, 0.1, 1.7, 4.2, 0, 4],
  ['green onion|scallion|spring onion', 'tbsp', 6, 32, 1.8, 7.3, 0.2, 2.6, 2.3, 0, 16],
  ['garlic|garlic clove', 'clove', 3, 149, 6.4, 33.1, 0.5, 2.1, 1.0, 0.1, 17],
  ['mushroom|white mushroom', 'cup', 70, 22, 3.1, 3.3, 0.3, 1.0, 2.0, 0, 5],
  ['asparagus', 'cup', 134, 20, 2.2, 3.9, 0.1, 2.1, 1.9, 0, 2],
  ['cooked asparagus|roasted asparagus|grilled asparagus', 'cup', 180, 22, 2.4, 4.1, 0.2, 2.0, 1.3, 0, 14],
  ['green beans|string beans', 'cup', 125, 35, 1.9, 7.9, 0.3, 3.2, 3.6, 0.1, 1],
  ['peas|green peas', 'cup', 160, 78, 5.2, 14.3, 0.3, 4.5, 5.5, 0, 72],
  ['snap peas|snow peas|sugar snap peas', 'cup', 63, 42, 2.8, 7.6, 0.2, 2.6, 4.0, 0, 4],
  ['corn|sweet corn', 'cup', 154, 96, 3.4, 21.0, 1.5, 2.4, 4.5, 0.2, 1],
  ['corn on the cob|ear of corn', 'piece', 103, 96, 3.4, 21.0, 1.5, 2.4, 4.5, 0.2, 1],
  ['baked potato|potato', 'piece', 173, 93, 2.5, 21.2, 0.1, 2.2, 1.2, 0, 10],
  ['boiled potato|boiled potatoes', 'cup', 156, 87, 1.9, 20.1, 0.1, 1.8, 0.9, 0, 4],
  ['red potato|baked red potato', 'piece', 173, 89, 2.3, 19.6, 0.2, 1.8, 1.4, 0, 12],
  ['sweet potato|baked sweet potato|yam', 'piece', 114, 90, 2.0, 20.7, 0.2, 3.3, 6.5, 0, 36],
  ['mashed potatoes|mashed potato', 'cup', 210, 113, 1.9, 16.8, 4.2, 1.5, 1.4, 2.6, 333],
  ['french fries|fries', 'serving', 117, 312, 3.4, 41.4, 14.7, 3.8, 0.3, 2.3, 210],
  ['beet|beets|cooked beets', 'cup', 170, 44, 1.7, 10.0, 0.2, 2.0, 8.0, 0, 77],
  ['brussels sprouts', 'cup', 156, 36, 2.6, 7.1, 0.5, 2.6, 1.7, 0.1, 21],
  ['eggplant', 'cup', 99, 35, 0.8, 8.7, 0.2, 2.5, 3.2, 0, 1],
  ['butternut squash', 'cup', 205, 40, 0.9, 10.5, 0.1, 3.2, 2.0, 0, 4],
  ['spaghetti squash', 'cup', 155, 27, 0.7, 6.5, 0.3, 1.4, 2.5, 0.1, 18],
  ['pumpkin|canned pumpkin|pumpkin puree', 'cup', 245, 34, 1.1, 8.1, 0.3, 2.9, 3.3, 0.1, 5],
  ['edamame', 'cup', 155, 121, 11.9, 8.9, 5.2, 5.2, 2.2, 0.6, 6],
  ['bean sprouts|mung bean sprouts', 'cup', 104, 30, 3.0, 5.9, 0.2, 1.8, 4.1, 0, 6],
  ['leek', 'piece', 89, 61, 1.5, 14.2, 0.3, 1.8, 3.9, 0, 20],
  ['parsnip', 'cup', 133, 75, 1.2, 18.0, 0.3, 4.9, 4.8, 0, 10],
  ['radish', 'piece', 4.5, 16, 0.7, 3.4, 0.1, 1.6, 1.9, 0, 39],
  ['okra', 'cup', 100, 33, 1.9, 7.5, 0.2, 3.2, 1.5, 0, 7],
  ['jalapeno|jalapeno pepper', 'piece', 14, 29, 0.9, 6.5, 0.4, 2.8, 4.1, 0.1, 3],
  ['artichoke', 'piece', 120, 53, 2.9, 11.9, 0.3, 5.7, 1.0, 0.1, 60],
  ['collard greens|collards', 'cup', 190, 33, 2.7, 5.7, 0.7, 4.0, 0.4, 0.1, 15],
  ['mixed vegetables|frozen mixed vegetables', 'cup', 182, 65, 2.9, 13.1, 0.2, 4.4, 3.1, 0, 35],
  ['kimchi', 'cup', 150, 15, 1.1, 2.4, 0.5, 1.6, 1.1, 0.1, 498],
  ['sauerkraut', 'cup', 142, 19, 0.9, 4.3, 0.1, 2.9, 1.8, 0, 661],
  ['dill pickle|pickle', 'piece', 65, 11, 0.3, 2.4, 0.2, 1.0, 1.1, 0.1, 875],
  ['black olives|olives', 'piece', 4.4, 115, 0.8, 6.3, 10.7, 3.2, 0, 1.4, 735],
  ['salsa', 'tbsp', 16, 36, 1.5, 7.0, 0.2, 1.9, 4.0, 0, 711],
  ['seaweed|nori', 'sheet', 2.6, 35, 5.8, 5.1, 0.3, 0.3, 0.5, 0.1, 48],
  ['water chestnuts', 'cup', 140, 97, 1.4, 23.9, 0.1, 3.0, 4.8, 0, 14],
  ['cooked carrots|steamed carrots|boiled carrots|roasted carrots', 'cup', 156, 35, 0.8, 8.2, 0.2, 3, 3.5, 0, 58],
  ['cooked cauliflower|steamed cauliflower|roasted cauliflower', 'cup', 124, 23, 1.8, 4.1, 0.5, 2.3, 2.1, 0.1, 15],
  ['cooked green beans|steamed green beans|sauteed green beans', 'cup', 125, 35, 1.9, 7.9, 0.3, 3.2, 3.6, 0.1, 1],
  ['cooked kale|sauteed kale|steamed kale', 'cup', 130, 28, 1.9, 5.6, 0.4, 2, 1.3, 0.1, 23],
  ['cooked mushrooms|sauteed mushrooms', 'cup', 156, 28, 2.2, 5.3, 0.5, 2.2, 2.3, 0.1, 2],
  ['cooked zucchini|grilled zucchini|sauteed zucchini', 'cup', 180, 15, 1.1, 2.7, 0.4, 1, 1.7, 0.1, 3],
  ['cooked cabbage|boiled cabbage', 'cup', 150, 23, 1.3, 5.5, 0.1, 1.9, 2.8, 0, 8],
  ['cooked bok choy|steamed bok choy', 'cup', 170, 12, 1.6, 1.8, 0.2, 1, 0.8, 0, 34],
  ['acorn squash|baked acorn squash', 'cup', 205, 56, 1.1, 14.6, 0.1, 4.4, null, 0, 4],
  ['turnip', 'cup', 130, 28, 0.9, 6.4, 0.1, 1.8, 3.8, 0, 67],
  ['fennel|fennel bulb', 'cup', 87, 31, 1.2, 7.3, 0.2, 3.1, 3.9, 0, 52],
  ['shallot|shallots', 'tbsp', 10, 72, 2.5, 16.8, 0.1, 3.2, 7.9, 0, 12],
  ['ginger|fresh ginger|ginger root', 'tsp', 2, 80, 1.8, 17.8, 0.8, 2, 1.7, 0.2, 13],
  ['cilantro|fresh cilantro|coriander leaves', 'cup', 16, 23, 2.1, 3.7, 0.5, 2.8, 0.9, 0, 46],
  ['parsley|fresh parsley', 'cup', 60, 36, 3, 6.3, 0.8, 3.3, 0.9, 0.1, 56],
  ['basil|fresh basil', 'cup', 24, 23, 3.2, 2.7, 0.6, 1.6, 0.3, 0, 4],
  ['watercress', 'cup', 34, 11, 2.3, 1.3, 0.1, 0.5, 0.2, 0, 41],
  ['swiss chard|chard', 'cup', 36, 19, 1.8, 3.7, 0.2, 1.6, 1.1, 0, 213],
  ['sun dried tomatoes|sun-dried tomatoes', 'cup', 54, 258, 14.1, 55.8, 3, 12.3, 37.6, 0.4, null],
  ['tomato paste', 'tbsp', 16, 82, 4.3, 18.9, 0.5, 4.1, 12.2, 0.1, 59],
  ['baked beans|canned baked beans', 'cup', 254, 94, 4.8, 21.1, 0.4, null, null, 0.1, 343],
  ['black eyed peas|black-eyed peas|cowpeas', 'cup', 172, 116, 7.7, 20.8, 0.5, 6.5, 3.3, 0.1, 4],
  ['split peas|cooked split peas', 'cup', 196, 118, 8.3, 21.1, 0.4, 8.3, 2.9, 0.1, 2],
  ['lima beans|butter beans', 'cup', 188, 115, 7.8, 20.9, 0.4, 7, 2.9, 0.1, 2],

  // ---------------- grains, bread, cereal
  ['white rice|rice|steamed rice|jasmine rice|basmati rice', 'cup', 158, 130, 2.7, 28.2, 0.3, 0.4, 0.1, 0.1, 1],
  ['brown rice', 'cup', 202, 123, 2.7, 25.6, 1.0, 1.6, 0.2, 0.3, 4],
  ['wild rice', 'cup', 164, 101, 4.0, 21.3, 0.3, 1.8, 0.7, 0, 3],
  ['uncooked white rice|dry rice|raw rice', 'cup', 185, 365, 7.1, 80.0, 0.7, 1.3, 0.1, 0.2, 5],
  ['uncooked brown rice|dry brown rice', 'cup', 190, 370, 7.9, 77.2, 2.9, 3.5, 0.9, 0.6, 7],
  ['quinoa', 'cup', 185, 120, 4.4, 21.3, 1.9, 2.8, 0.9, 0.2, 7],
  ['uncooked quinoa|dry quinoa', 'cup', 170, 368, 14.1, 64.2, 6.1, 7.0, null, 0.7, 5],
  ['couscous', 'cup', 157, 112, 3.8, 23.2, 0.2, 1.4, 0.1, 0, 5],
  ['barley|pearl barley', 'cup', 157, 123, 2.3, 28.2, 0.4, 3.8, 0.3, 0.1, 3],
  ['bulgur', 'cup', 182, 83, 3.1, 18.6, 0.2, 4.5, 0.1, 0, 5],
  ['oatmeal|porridge|cooked oats', 'cup', 234, 71, 2.5, 12.0, 1.5, 1.7, 0.3, 0.3, 4],
  ['oats|rolled oats|old fashioned oats|dry oats', 'cup', 81, 379, 13.2, 67.7, 6.5, 10.1, 1.0, 1.1, 6],
  ['pasta|spaghetti|penne|macaroni|rigatoni|linguine|fettuccine|cooked pasta|rotini|farfalle', 'cup', 140, 158, 5.8, 30.9, 0.9, 1.8, 0.6, 0.2, 1],
  ['dry pasta|uncooked pasta|dry spaghetti', 'oz', 28.35, 371, 13.0, 74.7, 1.5, 3.2, 2.7, 0.3, 6],
  ['whole wheat pasta|whole wheat spaghetti', 'cup', 140, 149, 6.0, 30.1, 1.7, 3.9, 0.8, 0.2, 4],
  ['egg noodles', 'cup', 160, 138, 4.5, 25.2, 2.1, 1.2, 0.4, 0.4, 5],
  ['rice noodles|rice vermicelli', 'cup', 176, 108, 1.8, 24.0, 0.2, 1.0, 0, 0, 19],
  ['soba|soba noodles', 'cup', 114, 99, 5.1, 21.4, 0.1, 0, null, 0, 60],
  ['white bread|bread|toast|white toast', 'slice', 28, 266, 8.9, 49.4, 3.3, 2.7, 5.7, 0.7, 490],
  ['whole wheat bread|wheat bread|whole wheat toast|wheat toast', 'slice', 32, 252, 12.4, 42.7, 3.5, 6.0, 4.4, 0.7, 450],
  ['sourdough|sourdough bread|sourdough toast|french bread|baguette', 'slice', 40, 274, 10.8, 51.9, 3.0, 2.2, 5.0, 0.7, 602],
  ['rye bread|rye toast', 'slice', 32, 259, 8.5, 48.3, 3.3, 5.8, 3.9, 0.6, 603],
  ['multigrain bread|multigrain toast', 'slice', 26, 265, 13.4, 43.3, 4.2, 7.4, 6.0, 0.9, 381],
  ['bagel|plain bagel', 'piece', 105, 250, 10.0, 48.9, 1.5, 2.1, 8.4, 0.2, 439],
  ['english muffin', 'piece', 57, 227, 8.9, 44.2, 1.7, 3.5, 3.5, 0.3, 425],
  ['croissant|butter croissant', 'piece', 57, 406, 8.2, 45.8, 21.0, 2.6, 11.3, 11.7, 384],
  ['blueberry muffin|muffin', 'piece', 113, 377, 4.4, 53.0, 16.0, 1.4, null, null, null],
  ['flour tortilla|tortilla|wrap', 'piece', 48, 306, 8.2, 49.4, 8.0, 3.5, 3.7, 2.9, 736],
  ['corn tortilla', 'piece', 26, 218, 5.7, 44.6, 2.9, 6.3, 0.9, 0.4, 45],
  ['taco shell|hard taco shell', 'piece', 13, 468, 7.2, 62.4, 22.6, 7.5, 1.3, 3.2, 368],
  ['pita|pita bread', 'piece', 60, 275, 9.1, 55.7, 1.2, 2.2, 1.3, 0.2, 536],
  ['naan', 'piece', 90, 291, 9.6, 50.6, 5.7, 2.2, null, null, null],
  ['hamburger bun|burger bun|hot dog bun|bun', 'piece', 44, 279, 9.8, 49.4, 4.4, 2.7, 6.6, 1.0, 479],
  ['dinner roll|roll|bread roll', 'piece', 28, 310, 10.9, 52.0, 6.5, 3.0, null, 1.5, 536],
  ['saltine|saltines|saltine crackers', 'piece', 3, 418, 9.5, 73.1, 8.6, 2.8, 1.3, 2.2, 937],
  ['graham cracker', 'piece', 7, 430, 6.7, 77.7, 10.6, 2.8, 24.4, 1.6, 457],
  ['pancake|pancakes', 'piece', 77, 227, 6.4, 28.3, 9.7, 0.9, null, 2.1, 439],
  ['waffle|waffles', 'piece', 75, 291, 7.9, 32.9, 14.1, null, null, 2.9, 511],
  ['french toast', 'slice', 65, 229, 7.7, 25.0, 10.8, null, null, 2.7, 479],
  ['granola', 'cup', 122, 489, 13.7, 53.9, 24.3, 8.9, 19.8, 4.1, 26],
  ['corn flakes', 'cup', 28, 357, 7.5, 84.1, 0.4, 3.3, 9.5, 0.1, 729],
  ['all purpose flour|flour|white flour', 'cup', 125, 364, 10.3, 76.3, 1.0, 2.7, 0.3, 0.2, 2],
  ['whole wheat flour', 'cup', 120, 340, 13.2, 72.0, 2.5, 10.7, 0.4, 0.4, 2],
  ['tortilla chips|corn chips', 'oz', 28.35, 472, 7.1, 67.8, 20.7, 5.4, 0.8, 2.8, 328],
  ['potato chips|chips|crisps', 'bag', 28, 532, 6.4, 53.8, 34.0, 3.1, 0.3, 3.4, 527],
  ['pretzels', 'oz', 28.35, 380, 10.3, 79.8, 2.9, 2.8, 2.8, 0.6, 1357],
  ['popcorn|air popped popcorn', 'cup', 8, 387, 12.9, 77.8, 4.5, 14.5, 0.9, 0.6, 8],
  ['rice cake|rice cakes', 'piece', 9, 387, 8.2, 81.5, 2.8, 4.2, 0.9, 0.6, 29],
  ['millet|cooked millet', 'cup', 174, 119, 3.5, 23.7, 1, 1.3, 0.1, 0.2, 2],
  ['buckwheat|kasha|buckwheat groats', 'cup', 168, 92, 3.4, 19.9, 0.6, 2.7, 0.9, 0.1, 4],
  ['cornmeal|yellow cornmeal', 'cup', 122, 362, 8.1, 76.9, 3.6, 7.3, 0.6, 0.5, 35],
  ['bread crumbs|breadcrumbs', 'cup', 108, 395, 13.4, 72, 5.3, 4.5, 6.2, 1.2, 732],

  // ---------------- eggs, meat, fish
  ['egg|raw egg|large egg', 'piece', 50, 143, 12.6, 0.7, 9.5, 0, 0.4, 3.1, 142],
  ['hard boiled egg|boiled egg|hard-boiled egg', 'piece', 50, 155, 12.6, 1.1, 10.6, 0, 1.1, 3.3, 124],
  ['fried egg', 'piece', 46, 196, 13.6, 0.8, 14.8, 0, 0.4, 4.3, 207],
  ['scrambled egg|scrambled eggs', 'piece', 61, 149, 10.0, 1.6, 11.0, 0, 1.4, 3.3, 145],
  ['poached egg', 'piece', 50, 143, 12.5, 0.7, 9.5, 0, 0.4, 3.1, 297],
  ['egg white|egg whites', 'piece', 33, 52, 10.9, 0.7, 0.2, 0, 0.7, 0, 166],
  ['chicken breast|grilled chicken breast|grilled chicken|roasted chicken breast|baked chicken breast|chicken breast cooked', 'piece', 172, 165, 31.0, 0, 3.6, 0, 0, 1.0, 74],
  ['raw chicken breast|chicken breast raw|raw chicken tenderloin|raw chicken tenders', 'oz', 28.35, 120, 22.5, 0, 2.6, 0, 0, 0.6, 45],
  ['chicken thigh|roasted chicken thigh|grilled chicken thigh', 'piece', 116, 179, 24.8, 0, 8.2, 0, 0, 2.3, 106],
  ['chicken drumstick|drumstick', 'piece', 96, 155, 24.2, 0, 5.7, 0, 0, 1.5, 128],
  ['chicken wing|wing|wings', 'piece', 34, 254, 23.8, 0, 16.9, 0, 0, 5.0, 98],
  ['roast chicken|rotisserie chicken|roasted chicken', 'oz', 28.35, 239, 27.3, 0, 13.6, 0, 0, 3.8, 82],
  ['turkey breast|roast turkey|roasted turkey breast', 'oz', 28.35, 147, 30.1, 0, 2.1, 0, 0, 0.6, 99],
  ['deli turkey|sliced turkey|turkey slices|turkey deli meat', 'slice', 28, 104, 17.0, 4.2, 1.7, 0.5, 3.5, 0.4, 1015],
  ['ground turkey|cooked ground turkey', 'oz', 28.35, 203, 27.4, 0, 10.4, 0, 0, 2.7, 78],
  ['ground beef|cooked ground beef|ground beef 80/20', 'oz', 28.35, 272, 25.9, 0, 17.9, 0, 0, 6.8, 81],
  ['lean ground beef|ground beef 90/10', 'oz', 28.35, 217, 26.1, 0, 11.7, 0, 0, 4.6, 72],
  ['raw ground beef', 'oz', 28.35, 254, 17.2, 0, 20.0, 0, 0, 7.6, 66],
  ['steak|sirloin|sirloin steak|grilled steak|beef steak', 'oz', 28.35, 250, 27.0, 0, 15.0, 0, 0, 6.0, 56],
  ['pork tenderloin', 'oz', 28.35, 143, 26.2, 0, 3.5, 0, 0, 1.2, 57],
  ['pork chop', 'piece', 157, 209, 25.6, 0, 11.1, 0, 0, 3.5, 55],
  ['bacon|bacon strip', 'slice', 11.5, 468, 33.9, 1.7, 35.1, 0, 0, 12.0, 1680],
  ['ham|sliced ham|deli ham', 'slice', 28, 163, 16.6, 3.8, 8.6, 1.3, null, 2.9, 814],
  ['beef jerky|jerky', 'oz', 28.35, 410, 33.2, 11.0, 25.6, 1.8, 9.0, 10.9, 1785],
  ['salmon|baked salmon|grilled salmon|salmon fillet', 'oz', 28.35, 206, 22.1, 0, 12.4, 0, 0, 2.5, 61],
  ['raw salmon', 'oz', 28.35, 208, 20.4, 0, 13.4, 0, 0, 3.1, 59],
  ['smoked salmon|lox', 'oz', 28.35, 117, 18.3, 0, 4.3, 0, 0, 0.9, 672],
  ['canned tuna|tuna|tuna in water', 'can', 113, 86, 19.4, 0, 1.0, 0, 0, 0.2, 247],
  ['shrimp|cooked shrimp|grilled shrimp', 'oz', 28.35, 119, 22.8, 1.5, 1.7, 0, 0, 0.5, 947],
  ['raw shrimp', 'oz', 28.35, 71, 13.6, 0.9, 1.0, 0, 0, 0.3, 566],
  ['cod|baked cod', 'oz', 28.35, 105, 22.8, 0, 0.9, 0, 0, 0.2, 78],
  ['tilapia', 'oz', 28.35, 128, 26.2, 0, 2.7, 0, 0, 0.9, 56],
  ['halibut', 'oz', 28.35, 111, 22.5, 0, 1.6, 0, 0, 0.3, 82],
  ['mahi mahi|mahi', 'oz', 28.35, 109, 23.7, 0, 0.9, 0, 0, 0.2, 113],
  ['trout|rainbow trout', 'oz', 28.35, 168, 23.8, 0, 7.4, 0, 0, 2.2, 61],
  ['sardines|canned sardines', 'can', 92, 208, 24.6, 0, 11.5, 0, 0, 1.5, 307],
  ['scallops', 'oz', 28.35, 111, 20.5, 5.4, 0.8, 0, 0, 0.2, 667],
  ['crab|crab meat', 'oz', 28.35, 83, 17.9, 0, 0.7, 0, 0, 0.1, 395],
  ['lobster', 'oz', 28.35, 89, 19.0, 0, 0.9, 0, 0, 0.2, 486],
  ['ground pork|cooked ground pork', 'oz', 28.35, 297, 25.7, 0, 20.8, 0, 0, 7.7, 73],
  ['pepperoni', 'oz', 28.35, 504, 19.3, 1.2, 46.3, 0, null, 17.7, 1582],
  ['pork rinds|chicharrones', 'oz', 28.35, 544, 61.3, 0, 31.3, 0, 0, 11.4, 1818],
  ['ahi|ahi tuna|tuna steak|yellowfin tuna|seared tuna', 'oz', 28.35, 130, 29.2, 0, 0.6, 0, 0, 0.2, 54],
  ['tuna in oil|canned tuna in oil', 'oz', 28.35, 198, 29.1, 0, 8.2, 0, 0, 1.5, 354],
  ['sea bass|seabass', 'oz', 28.35, 124, 23.6, 0, 2.6, 0, 0, 0.7, 87],
  ['anchovies|anchovy', 'oz', 28.35, 210, 28.9, 0, 9.7, 0, 0, 2.2, 3668],
  ['mussels|steamed mussels', 'oz', 28.35, 172, 23.8, 7.4, 4.5, 0, 0, 0.9, 369],
  ['clams|steamed clams', 'oz', 28.35, 148, 25.6, 5.1, 2, 0, 0, 0.2, 112],
  ['fried calamari|calamari|fried squid', 'oz', 28.35, 175, 17.9, 7.8, 7.5, 0, null, 1.9, 306],

  // ---------------- beans, soy, nuts, seeds
  ['tofu|soft tofu|regular tofu', 'oz', 28.35, 76, 8.1, 1.9, 4.8, 0.3, 0.6, 0.7, 7],
  ['firm tofu|extra firm tofu', 'oz', 28.35, 144, 17.3, 2.8, 8.7, 2.3, 0.6, 1.3, 14],
  ['tempeh', 'cup', 166, 192, 20.3, 7.6, 10.8, null, null, 2.2, 9],
  ['black beans', 'cup', 172, 132, 8.9, 23.7, 0.5, 8.7, 0.3, 0.1, 1],
  ['kidney beans|red kidney beans', 'cup', 177, 127, 8.7, 22.8, 0.5, 6.4, 0.3, 0.1, 2],
  ['chickpeas|garbanzo beans', 'cup', 164, 164, 8.9, 27.4, 2.6, 7.6, 4.8, 0.3, 7],
  ['lentils|cooked lentils', 'cup', 198, 116, 9.0, 20.1, 0.4, 7.9, 1.8, 0.1, 2],
  ['dry lentils|uncooked lentils', 'cup', 192, 352, 24.6, 63.4, 1.1, 10.7, 2.0, 0.2, 6],
  ['pinto beans', 'cup', 171, 143, 9.0, 26.2, 0.7, 9.0, 0.3, 0.1, 1],
  ['white beans|cannellini beans|navy beans', 'cup', 179, 139, 9.7, 25.1, 0.4, 6.3, 0.3, 0.1, 6],
  ['hummus', 'tbsp', 15, 237, 7.8, 15.0, 17.8, 5.5, 0.6, 2.6, 426],
  ['peanut butter', 'tbsp', 16, 598, 22.2, 22.3, 51.4, 5.0, 10.5, 10.3, 426],
  ['almond butter', 'tbsp', 16, 614, 21.0, 18.8, 55.5, 10.3, 4.4, 4.2, 7],
  ['almonds|almond', 'oz', 28.35, 579, 21.2, 21.6, 49.9, 12.5, 4.4, 3.8, 1],
  ['walnuts', 'oz', 28.35, 654, 15.2, 13.7, 65.2, 6.7, 2.6, 6.1, 2],
  ['cashews', 'oz', 28.35, 553, 18.2, 30.2, 43.9, 3.3, 5.9, 7.8, 12],
  ['peanuts|roasted peanuts', 'oz', 28.35, 587, 24.4, 21.3, 49.7, 8.4, 4.9, 6.9, 6],
  ['pistachios', 'oz', 28.35, 560, 20.2, 27.2, 45.3, 10.6, 7.7, 5.9, 1],
  ['pecans', 'oz', 28.35, 691, 9.2, 13.9, 72.0, 9.6, 4.0, 6.2, 0],
  ['macadamia nuts|macadamias', 'oz', 28.35, 718, 7.9, 13.8, 75.8, 8.6, 4.6, 12.1, 5],
  ['hazelnuts', 'oz', 28.35, 628, 15.0, 16.7, 60.8, 9.7, 4.3, 4.5, 0],
  ['trail mix', 'oz', 28.35, 462, 13.8, 44.9, 29.4, null, null, 5.6, 229],
  ['sunflower seeds', 'oz', 28.35, 584, 20.8, 20.0, 51.5, 8.6, 2.6, 4.5, 9],
  ['pumpkin seeds|pepitas', 'oz', 28.35, 559, 30.2, 10.7, 49.1, 6.0, 1.4, 8.7, 7],
  ['chia seeds|chia', 'tbsp', 12, 486, 16.5, 42.1, 30.7, 34.4, null, 3.3, 16],
  ['flaxseed|ground flaxseed|flax', 'tbsp', 7, 534, 18.3, 28.9, 42.2, 27.3, 1.6, 3.7, 30],
  ['sesame seeds', 'tbsp', 9, 573, 17.7, 23.5, 49.7, 11.8, 0.3, 7.0, 11],
  ['tahini', 'tbsp', 15, 595, 17.0, 21.2, 53.8, 9.3, 0.5, 7.5, 115],
  ['brazil nuts', 'oz', 28.35, 659, 14.3, 11.7, 67.1, 7.5, 2.3, 16.1, 3],
  ['pine nuts|pignoli', 'oz', 28.35, 673, 13.7, 13.1, 68.4, 3.7, 3.6, 4.9, 2],

  // ---------------- dairy
  ['milk|whole milk', 'cup', 244, 61, 3.2, 4.8, 3.3, 0, 5.1, 1.9, 43],
  ['2% milk|reduced fat milk|2 percent milk', 'cup', 244, 50, 3.3, 4.8, 2.0, 0, 5.1, 1.3, 47],
  ['1% milk|low fat milk|1 percent milk', 'cup', 244, 42, 3.4, 5.0, 1.0, 0, 5.2, 0.6, 44],
  ['skim milk|nonfat milk|fat free milk', 'cup', 245, 34, 3.4, 5.0, 0.1, 0, 5.1, 0.1, 42],
  ['chocolate milk', 'cup', 250, 83, 3.2, 10.3, 3.4, 0.8, 9.5, 2.1, 60],
  ['almond milk|unsweetened almond milk', 'cup', 240, 15, 0.6, 0.6, 1.1, 0.2, 0, 0.1, 72],
  ['soy milk|soymilk', 'cup', 243, 33, 2.9, 1.7, 1.6, 0.4, 1.0, 0.2, 37],
  ['kefir', 'cup', 243, 41, 3.8, 4.5, 1.0, 0, 4.6, 0.6, 40],
  ['greek yogurt|plain greek yogurt|nonfat greek yogurt', 'cup', 245, 59, 10.2, 3.6, 0.4, 0, 3.2, 0.1, 36],
  ['whole milk greek yogurt|full fat greek yogurt', 'cup', 245, 97, 9.0, 4.0, 5.0, 0, 4.0, 2.4, 35],
  ['yogurt|plain yogurt|whole milk yogurt', 'cup', 245, 61, 3.5, 4.7, 3.3, 0, 4.7, 2.1, 46],
  ['low fat yogurt|lowfat yogurt', 'cup', 245, 63, 5.3, 7.0, 1.6, 0, 7.0, 1.0, 70],
  ['vanilla yogurt', 'cup', 245, 85, 4.9, 13.8, 1.2, 0, 13.8, 0.8, 66],
  ['cottage cheese|low fat cottage cheese', 'cup', 226, 81, 10.5, 4.8, 2.3, 0, 4.0, 1.4, 308],
  ['full fat cottage cheese|whole milk cottage cheese', 'cup', 210, 98, 11.1, 3.4, 4.3, 0, 2.7, 1.7, 364],
  ['cheddar|cheddar cheese', 'slice', 28, 403, 22.9, 3.4, 33.3, 0, 0.5, 18.9, 653],
  ['mozzarella|mozzarella cheese|fresh mozzarella', 'oz', 28.35, 299, 22.2, 2.4, 22.1, 0, 1.0, 13.9, 486],
  ['part skim mozzarella', 'oz', 28.35, 254, 24.3, 2.8, 15.9, 0, 1.1, 10.1, 619],
  ['string cheese|cheese stick', 'piece', 28, 254, 24.3, 2.8, 15.9, 0, 1.1, 10.1, 619],
  ['parmesan|grated parmesan|parmesan cheese', 'tbsp', 5, 420, 28.4, 13.9, 27.8, 0, 0.1, 15.4, 1800],
  ['cream cheese', 'tbsp', 14.5, 350, 6.2, 5.5, 34.4, 0, 3.8, 20.2, 314],
  ['feta|feta cheese', 'oz', 28.35, 265, 14.2, 3.9, 21.5, 0, 0, 13.3, 1140],
  ['swiss cheese|swiss', 'slice', 28, 393, 27.0, 1.4, 31.0, 0, 0, 18.2, 187],
  ['provolone', 'slice', 28, 351, 25.6, 2.1, 26.6, 0, 0.6, 17.1, 727],
  ['monterey jack|pepper jack|monterey jack cheese|shredded monterey jack', 'cup', 113, 373, 24.5, 0.7, 30.3, 0, 0.5, 19.1, 600], // 170844; a cup shredded, so recipes in cups convert
  ['gouda', 'oz', 28.35, 356, 24.9, 2.2, 27.4, 0, 2.2, 17.6, 819],
  ['brie', 'oz', 28.35, 334, 20.8, 0.5, 27.7, 0, 0.5, 17.4, 629],
  ['blue cheese', 'oz', 28.35, 353, 21.4, 2.3, 28.7, 0, 0.5, 18.7, 1146],
  ['goat cheese', 'oz', 28.35, 264, 18.5, 0, 21.1, 0, 0, 14.6, 459],
  ['ricotta|whole milk ricotta', 'cup', 246, 150, 7.5, 7.3, 10.2, 0, 0.3, 6.4, 110],
  ['part skim ricotta', 'cup', 246, 138, 11.4, 5.1, 7.9, 0, 0.3, 4.9, 99],
  ['butter', 'tbsp', 14, 717, 0.9, 0.1, 81.1, 0, 0.1, 51.4, 11],
  ['sour cream', 'tbsp', 12, 198, 2.4, 4.6, 19.4, 0, 3.4, 10.1, 31],
  ['heavy cream|heavy whipping cream', 'tbsp', 15, 340, 2.8, 2.7, 36.1, 0, 2.9, 23.0, 27],
  ['half and half', 'tbsp', 15, 131, 3.0, 4.3, 11.5, 0, 4.1, 7.2, 61],
  ['ice cream|vanilla ice cream', 'cup', 132, 207, 3.5, 23.6, 11.0, 0.7, 21.2, 6.8, 80],
  ['buttermilk|lowfat buttermilk', 'cup', 245, 40, 3.3, 4.8, 0.9, 0, 4.8, 0.5, 190],
  ['goat milk', 'cup', 244, 69, 3.6, 4.5, 4.1, 0, 4.5, 2.7, 50],
  ['sweetened condensed milk|condensed milk', 'tbsp', 19.4, 321, 7.9, 54.4, 8.7, 0, 54.4, 5.5, 127],
  ['evaporated milk', 'cup', 252, 134, 6.8, 10, 7.6, 0, 10, 4.6, 106],
  ['colby|colby cheese', 'oz', 28.35, 394, 23.8, 2.6, 32.1, 0, 0.5, 20.2, 604],
  ['muenster|muenster cheese', 'oz', 28.35, 368, 23.4, 1.1, 30, 0, 1.1, 19.1, 628],
  ['rice milk', 'cup', 240, 47, 0.3, 9.2, 1, 0.3, 5.3, 0.1, 39],

  // ---------------- fats, sweeteners, condiments
  ['olive oil|extra virgin olive oil', 'tbsp', 13.5, 884, 0, 0, 100, 0, 0, 13.8, 2],
  ['vegetable oil|canola oil|cooking oil', 'tbsp', 14, 884, 0, 0, 100, 0, 0, 7.4, 0],
  ['coconut oil', 'tbsp', 13.6, 892, 0, 0, 99.1, 0, 0, 82.5, 0],
  ['sesame oil', 'tbsp', 13.6, 884, 0, 0, 100, 0, 0, 14.2, 0],
  ['mayonnaise|mayo', 'tbsp', 14, 680, 1.0, 0.6, 74.9, 0, 0.6, 11.7, 635],
  ['ketchup', 'tbsp', 17, 101, 1.0, 27.4, 0.1, 0.3, 22.8, 0, 907],
  ['mustard|yellow mustard', 'tsp', 5, 60, 3.7, 5.8, 3.3, 4.0, 0.9, 0.2, 1104],
  ['bbq sauce|barbecue sauce', 'tbsp', 17, 172, 0.8, 40.8, 0.6, 0.9, 33.2, 0.1, 1027],
  ['soy sauce', 'tbsp', 16, 53, 8.1, 4.9, 0.6, 0.8, 0.4, 0.1, 5493],
  ['teriyaki sauce', 'tbsp', 18, 89, 5.9, 15.6, 0, 0.1, 14.2, 0, 3833],
  ['fish sauce', 'tbsp', 18, 35, 5.1, 3.6, 0, 0, 3.6, 0, 7851],
  ['oyster sauce', 'tbsp', 18, 51, 1.4, 10.9, 0.3, 0.3, null, 0.1, 2733],
  ['hoisin sauce|hoisin', 'tbsp', 16, 220, 3.3, 44.1, 3.4, 2.8, 27.3, 0.6, 1615],
  ['balsamic vinegar|balsamic', 'tbsp', 16, 88, 0.5, 17.0, 0, 0, 15.0, 0, 23],
  ['ranch|ranch dressing', 'tbsp', 15, 430, 1.3, 5.9, 44.5, 0, 4.7, 7.0, 901],
  ['marinara|marinara sauce|pasta sauce|tomato sauce', 'cup', 250, 50, 1.4, 7.9, 1.5, 1.9, 5.4, 0.2, 437],
  ['honey', 'tbsp', 21, 304, 0.3, 82.4, 0, 0.2, 82.1, 0, 4],
  ['maple syrup', 'tbsp', 20, 260, 0, 67.0, 0.1, 0, 60.5, 0, 12],
  ['sugar|white sugar|granulated sugar', 'tsp', 4.2, 387, 0, 100, 0, 0, 99.8, 0, 1],
  ['brown sugar', 'tsp', 4.6, 380, 0.1, 98.1, 0, 0, 97.0, 0, 28],
  ['jam|jelly|strawberry jam|preserves', 'tbsp', 20, 278, 0.4, 68.9, 0.1, 1.1, 48.5, 0, 32],
  ['nutella|chocolate hazelnut spread', 'tbsp', 18.5, 539, 6.0, 57.5, 31.0, 5.4, 56.3, 10.6, 41],
  ['cocoa powder|unsweetened cocoa', 'tbsp', 5.4, 228, 19.6, 57.9, 13.7, 37.0, 1.8, 8.1, 21],
  ['chocolate chips|semisweet chocolate chips', 'tbsp', 10, 479, 4.2, 63.9, 30.0, 5.9, 54.5, 17.8, 11],
  ['cornstarch', 'tbsp', 8, 381, 0.3, 91.3, 0.1, 0.9, 0, 0, 9],
  ['ghee|clarified butter', 'tbsp', 12.8, 876, 0.3, 0, 99.5, 0, 0, 61.9, 2],
  ['lard', 'tbsp', 12.8, 902, 0, 0, 100, 0, 0, 39.2, 0],
  ['peanut oil', 'tbsp', 13.5, 884, 0, 0, 100, 0, 0, 16.9, 0],
  ['worcestershire sauce|worcestershire', 'tbsp', 17, 78, 0, 19.5, 0, 0, 10, 0, 980],
  ['hot sauce|tabasco|pepper sauce', 'tsp', 4.7, 11, 0.5, 1.8, 0.4, 0.3, 1.3, 0, 2643],
  ['horseradish|prepared horseradish', 'tsp', 5, 48, 1.2, 11.3, 0.7, 3.3, 8, 0.1, 420],
  ['capers', 'tbsp', 8.6, 23, 2.4, 4.9, 0.9, 3.2, 0.4, 0.2, 2348],
  ['relish|sweet relish|pickle relish', 'tbsp', 15, 130, 0.4, 35.1, 0.5, 1.1, 29.1, 0.1, 811],
  ['miso|miso paste', 'tbsp', 17, 199, 11.7, 25.4, 6, 5.4, 6.2, 1, 3728],
  ['vinegar|white vinegar|distilled vinegar|rice vinegar|rice wine vinegar', 'tbsp', 14.9, 18, 0, 0, 0, 0, 0, 0, 2],
  ['apple cider vinegar|cider vinegar', 'tbsp', 14.9, 21, 0, 0.9, 0, 0, 0.4, 0, 5],
  ['agave|agave syrup|agave nectar', 'tbsp', 21, 310, 0.1, 76.4, 0.5, 0.2, 68, 0, 4],
  ['molasses', 'tbsp', 20, 290, 0, 74.7, 0.1, 0, 74.7, 0, 37],
  ['powdered sugar|confectioners sugar|icing sugar', 'tbsp', 8, 389, 0, 99.8, 0, 0, 97.8, 0, 2],
  ['chocolate syrup', 'tbsp', 19, 279, 2.1, 65.1, 1.1, 2.8, 49.9, 0.6, 72],
  ['vanilla extract|vanilla', 'tsp', 4.2, 288, 0.1, 12.7, 0.1, 0, 12.7, 0, 9],
  ['cinnamon|ground cinnamon', 'tsp', 2.6, 247, 4, 80.6, 1.2, 53.1, 2.2, 0.3, 10],
  ['salt|table salt', 'tsp', 6, 0, 0, 0, 0, 0, 0, 0, 38758],
  ['coconut milk|canned coconut milk', 'cup', 226, 197, 2, 2.8, 21.3, 0, null, 18.9, 13],

  // ---------------- drinks
  ['coffee|black coffee|brewed coffee|drip coffee', 'cup', 237, 1, 0.1, 0, 0, 0, 0, 0, 2],
  ['espresso|espresso shot', 'shot', 30, 9, 0.1, 1.7, 0.2, 0, 0, 0.1, 14],
  ['tea|black tea|green tea|brewed tea', 'cup', 237, 1, 0, 0.3, 0, 0, 0, 0, 3],
  ['cola|coke|soda|pepsi', 'can', 368, 38, 0, 10.6, 0, 0, 9.0, 0, 4],
  ['diet soda|diet coke|coke zero', 'can', 355, 1, 0.1, 0.1, 0, 0, 0, 0, 8],
  ['ginger ale', 'can', 366, 34, 0, 8.8, 0, 0, 8.7, 0, 7],
  ['sparkling water|seltzer|club soda', 'can', 355, 0, 0, 0, 0, 0, 0, 0, 21],
  ['beer|regular beer|lager', 'can', 356, 43, 0.5, 3.6, 0, 0, 0, 0, 4],
  ['light beer', 'can', 354, 29, 0.2, 1.6, 0, 0, 0.1, 0, 4],
  ['red wine|wine|cabernet|merlot|pinot noir', 'glass', 147, 85, 0.1, 2.6, 0, 0, 0.6, 0, 4],
  ['white wine|chardonnay|sauvignon blanc|pinot grigio', 'glass', 147, 82, 0.1, 2.6, 0, 0, 1.0, 0, 5],
  ['vodka|whiskey|tequila|rum|gin|bourbon|spirits|liquor', 'shot', 42, 231, 0, 0, 0, 0, 0, 0, 1],
  ['sake|rice wine', 'fl oz', 29.1, 134, 0.5, 5, 0, 0, null, 0, 2],

  // ---------------- sweets and snacks
  ['dark chocolate', 'square', 10, 598, 7.8, 45.9, 42.6, 10.9, 24.0, 24.5, 20],
  ['milk chocolate|chocolate bar', 'bar', 43, 535, 7.7, 59.4, 29.7, 3.4, 51.5, 18.5, 79],
  ['chocolate chip cookie|cookie', 'piece', 16, 488, 5.4, 64.0, 24.7, 2.4, null, null, null],
  ['oreo|oreos|sandwich cookie', 'piece', 11, 471, 4.8, 68.0, 20.0, 3.0, null, null, null],
  ['brownie', 'piece', 56, 405, 4.8, 63.9, 16.3, 2.1, null, 4.2, 288],
  ['glazed donut|donut|doughnut', 'piece', 60, 403, 6.4, 44.3, 22.9, 1.2, null, null, null],
  ['chocolate cake', 'slice', 64, 367, 4.1, 54.6, 16.4, 2.8, null, null, null],
  ['cheesecake', 'slice', 80, 321, 5.5, 25.5, 22.5, 0.4, 21.8, 9.9, 438],
  ['apple pie', 'slice', 125, 237, 1.9, 34.0, 11.0, 1.6, null, 3.8, 201],
  ['marshmallow|marshmallows', 'piece', 7, 318, 1.8, 81.3, 0.2, 0.1, 57.6, 0.1, 80],
  ['jelly beans', 'piece', 1.1, 375, 0, 93.6, 0.1, 0.2, 55.0, 0, 50],
  ['m&ms|m and ms|chocolate candies', 'oz', 28.35, 492, 4.3, 71.2, 21.1, 2.8, 63.7, 13.1, 61],

  // ---------------- recipe staples as bought (raw meat). Recipes give amounts as bought, so
  // recipe-nutrition.js looks for "raw X" first. FDC SR Legacy, 2026-12-06 (fdcId in the comment).
  ['raw beef stew meat|raw stew beef|raw beef chuck stew meat|raw chuck for stew', 'oz', 28.35, 128, 21.8, 0.2, 4.5, 0, 0, 1.9, 80], // 171206
  ['raw beef short ribs|raw short ribs|raw boneless short ribs', 'oz', 28.35, 240, 17.2, 0, 19.0, 0, 0, 8.1, 75], // 170827 (boneless)
  ['raw ribeye|raw rib eye|raw ribeye steak|raw rib eye steak', 'oz', 28.35, 228, 19.3, 0.1, 16.7, 0, 0, 7.4, 52], // 173402
  // Carne asada is most often flank (or skirt) steak, sold sliced thin.
  ['raw flank steak|raw flank|raw carne asada', 'oz', 28.35, 155, 21.2, 0, 7.2, 0, 0, 3.0, 54], // 169563
  ['raw beef chuck roast|raw chuck roast|raw beef chuck|raw chuck|raw pot roast|raw beef pot roast', 'oz', 28.35, 244, 19.2, 0, 18.0, 0, 0, 7.3, 62], // 169491 (arm pot roast)
  ['raw chicken thigh|raw boneless chicken thigh', 'oz', 28.35, 121, 19.7, 0, 4.1, 0, 0, 1.1, 95], // 173627 (meat only)
  ['raw cod|raw white fish|raw whitefish|raw fish|raw fish fillet', 'oz', 28.35, 82, 17.8, 0, 0.7, 0, 0, 0.1, 54], // 171955
  ['raw tilapia', 'oz', 28.35, 96, 20.1, 0, 1.7, 0, 0, 0.6, 52], // 175176

  // ---------------- recipe staples: cooked chicken, canned goods, broth, cheese by the cup. FDC SR Legacy,
  // 2026-12-06 (fdcId in the comment); cheese cups are shredded or crumbled, as recipes measure them.
  ['cooked chicken|shredded chicken|chicken meat|diced chicken|chopped chicken', 'cup', 140, 190, 28.9, 0, 7.4, 0, 0, 2.0, 86], // 171054
  ['hominy|canned hominy|white hominy', 'cup', 165, 72, 1.5, 14.3, 0.9, 2.5, 1.5, 0.1, 267], // 169701
  ['refried beans|canned refried beans', 'cup', 238, 90, 5.0, 13.6, 2.0, 3.7, 0.5, 0.6, 370], // 172438
  ['masa harina|masa|masa flour|corn masa flour', 'cup', 114, 363, 8.5, 76.6, 3.7, 6.4, 1.6, 0.5, 5], // 169694
  ['chicken broth|chicken stock', 'cup', 249, 6, 0.6, 0.4, 0.2, 0, 0.4, 0, 371], // 174536
  ['beef broth|beef stock', 'cup', 240, 7, 1.1, 0, 0.2, 0, 0, 0.1, 372], // 171538
  ['crushed tomatoes|canned crushed tomatoes', 'cup', 242, 32, 1.6, 7.3, 0.3, 1.9, 4.4, 0, 186], // 170501
  ['enchilada sauce|red enchilada sauce', 'cup', 224, 30, 0.6, 4.9, 0.9, 0.5, 1.8, 0.1, 547], // 174074
  ['lime juice', 'tbsp', 15.4, 25, 0.4, 8.4, 0.1, 0.4, 1.7, 0, 2], // 168156
  ['lemon juice', 'tbsp', 15.25, 22, 0.4, 6.9, 0.2, 0.3, 2.5, 0, 1], // 167747
  // Oaxaca cheese is not in SR Legacy; it is a stretched-curd cheese like whole-milk mozzarella, whose values it uses.
  ['oaxaca|oaxaca cheese|quesillo', 'cup', 112, 299, 22.2, 2.4, 22.1, 0, 0, 13.9, 486], // 170845
  ['american cheese|american cheese slice', 'slice', 21, 366, 18.1, 4.8, 30.7, 0, 2.3, 18.1, 1671], // 170853
  ['queso fresco', 'cup', 122, 299, 18.1, 3.0, 23.8, 0, 2.3, 12.9, 751], // 172223
  ['french roll', 'piece', 38, 277, 8.6, 50.2, 4.3, 3.2, 0.3, 1.0, 574], // 172795
  ['hard roll|kaiser roll', 'piece', 57, 293, 9.9, 52.7, 4.3, 2.3, 1.8, 0.6, 544], // 175031

  // ---------------- prepared foods
  ['cheese pizza|pizza|margherita pizza|pizza slice', 'slice', 107, 266, 11.4, 33.3, 9.7, 2.3, 3.6, 4.5, 598],
  ['pepperoni pizza', 'slice', 113, 289, 12.6, 32.0, 12.4, 2.4, 3.7, 4.9, 664],
  ['falafel', 'piece', 17, 333, 13.3, 31.8, 17.8, null, null, 2.4, 294],
  ['chicken noodle soup', 'cup', 241, 26, 1.6, 3.0, 0.8, 0.2, null, 0.2, 343],
  ['tomato soup', 'cup', 244, 30, 0.8, 6.6, 0.3, 0.5, 4.0, 0.1, 270],
];

/** A row as nutrition: { name, unit, grams, per_unit: {calories, protein_g, ...} } for one unit. */
function entry(row) {
  const [names, unit, grams, kcal, p, c, f, fib, sugar, sat, sodium] = row;
  const k = grams / 100;
  const r = (v, d = 1) => Math.round(v * k * 10 ** d) / 10 ** d;
  const per = { calories: r(kcal, 2), protein_g: r(p, 2), carbs_g: r(c, 2), fat_g: r(f, 2) };
  if (fib != null) per.fiber_g = r(fib, 2);
  if (sugar != null) per.sugar_g = r(sugar, 2);
  if (sat != null) per.sat_fat_g = r(sat, 2);
  if (sodium != null) per.sodium_mg = r(sodium, 1);
  return { name: names.split('|')[0], unit, grams, per_unit: per };
}

let index;

/**
 * The table row for a food key (see foodKey in memory.js), or null. The index is built on first
 * use, with the same key function the memory uses. Names that two foods share match neither.
 */
export function usdaFood(key, keyOf) {
  if (!index) {
    index = new Map();
    for (const row of ROWS) {
      for (const n of row[0].split('|')) {
        const k = keyOf(n);
        // Two foods with one key ("milk chocolate", "chocolate milk") match neither.
        index.set(k, index.has(k) && index.get(k) !== row ? null : row);
      }
    }
  }
  const row = index.get(key);
  return row ? entry(row) : null;
}

/** How many foods the table has (rows, not synonyms). */
export const USDA_FOODS = ROWS.length;
