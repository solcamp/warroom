// WARROOM MEMBERSHIP APPLICATION

const joinForm = document.getElementById("joinForm");
const message = document.getElementById("message");

joinForm.addEventListener("submit", function (event) {
    event.preventDefault();

    // Get applicant information
    const fullname = document.getElementById("fullname").value.trim();
    const email = document.getElementById("email").value.trim().toLowerCase();
    const phone = document.getElementById("phone").value.trim();

    // Get all selected skills
    const skillsSelect = document.getElementById("skills");

    const skills = Array.from(skillsSelect.selectedOptions)
        .map(option => option.value);

    // Basic validation
    if (!fullname || !email || !phone || skills.length === 0) {
        showMessage("Please complete all fields before submitting.", "error");
        return;
    }

    // Create application
    const application = {
        id: Date.now(),
        fullname: fullname,
        email: email,
        phone: phone,
        skills: skills,
        status: "Pending",
        date: new Date().toISOString()
    };

    try {
        // Get existing applications
        const savedApplications = JSON.parse(
            localStorage.getItem("warroomApplications") || "[]"
        );

        // Check for an existing application from this email
        const alreadyApplied = savedApplications.some(
            app => app.email === email
        );

        if (alreadyApplied) {
            showMessage(
                "An application with this email already exists.",
                "error"
            );
            return;
        }

        // Save the new application
        savedApplications.push(application);

        localStorage.setItem(
            "warroomApplications",
            JSON.stringify(savedApplications)
        );

        // Show success message
        showMessage(
            "Application submitted successfully! Your application is now pending waiting for war room admin approval.",
            "success"
        );

        // Clear the form
        joinForm.reset();

    } catch (error) {
        console.error("Application saving failed:", error);

        showMessage(
            "We could not save your application. Please try again.",
            "error"
        );
    }
});

// Display feedback to the applicant
function showMessage(text, type) {
    message.textContent = text;
    message.className = type;
}