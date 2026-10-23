// =========================
// WARROOM JAVASCRIPT
// =========================


// =========================
// 1. CONTACT FORM
// =========================

const form = document.querySelector(".contact-form");

if (form) {

    form.addEventListener("submit", function(event) {

        // Stop the page from refreshing
        event.preventDefault();

        alert("Thank you for contacting Warroom! We will get back to you soon.");

        // Clear the form
        form.reset();

    });

}


// =========================
// 2. NAVIGATION ACTIVE LINK
// =========================

const sections = document.querySelectorAll("section");
const navLinks = document.querySelectorAll("nav a");

window.addEventListener("scroll", function() {

    let currentSection = "";

    sections.forEach(function(section) {

        const sectionTop = section.offsetTop;

        if (window.scrollY >= sectionTop - 150) {

            currentSection = section.getAttribute("id");

        }

    });


    navLinks.forEach(function(link) {

        link.classList.remove("active");

        if (link.getAttribute("href") === "#" + currentSection) {

            link.classList.add("active");

        }

    });

});


// =========================
// 3. SCROLL REVEAL
// =========================

const revealElements = document.querySelectorAll(
    ".section, .impact-card, .skill-card, .community-section"
);

const observer = new IntersectionObserver(
    function(entries) {

        entries.forEach(function(entry) {

            if (entry.isIntersecting) {

                entry.target.classList.add("show");

            }

        });

    },
    {
        threshold: 0.15
    }
);


revealElements.forEach(function(element) {

    observer.observe(element);

});


// =========================
// 4. WELCOME MESSAGE
// =========================

console.log("Welcome to the Warroom website!");


// =========================
// 5. CURRENT YEAR
// =========================

const year = document.querySelector(".footer-bottom p");

if (year) {

    const currentYear = new Date().getFullYear();

    year.innerHTML =
        `&copy; ${currentYear} Warroom. All rights reserved.`;

}