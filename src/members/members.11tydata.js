// Directory data for member listings (organisations that joined the coalition
// and asked to be listed).
//
// Same reasoning as the Casebook: the permalink is COMPUTED, so a listing that
// is still awaiting review gets no page at all — not merely a place off the
// members list. The entries hold only what the organisation agreed to publish;
// contact details go to the inbox and are never written here.
module.exports = {
  layout: "layouts/member.njk",
  section: "about",
  cta: true,
  eleventyComputed: {
    permalink: (data) =>
      data.published === false ? false : `/member-${data.page.fileSlug}.html`,
    title: (data) => data.name || data.title,
    description: (data) =>
      data.summary
        ? String(data.summary).replace(/[#*_>\[\]()`]/g, "").replace(/\s+/g, " ").trim().slice(0, 155)
        : `${data.name} is a member of the Healthier UK coalition.`,
  },
};
